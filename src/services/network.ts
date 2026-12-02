import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY, hashPassword } from './supabase';

const SAFE_ROOM_COLUMNS =
  'room_code, host_id, host_name, guest_id, guest_name, config, status, current_turn, current_question, created_at, updated_at, is_secret, disconnected_player_id, disconnect_expires_at';
import type { RealtimeChannel } from '@supabase/supabase-js';
import type { NetworkMessage, RoomConfig, Question } from '../types/game';

type MessageHandler = (msg: NetworkMessage) => void;
type StatusHandler = (connected: boolean, error?: string) => void;

export interface RoomRecord {
  room_code: string;
  host_id: string;
  host_name: string;
  guest_id?: string | null;
  guest_name?: string | null;
  config: RoomConfig;
  status: 'waiting' | 'choosing' | 'playing' | 'finished';
  current_turn?: string | null;
  current_question?: Question | null;
  is_secret?: boolean;
  password?: string | null;
  created_at?: string;
  disconnected_player_id?: string | null;
  disconnect_expires_at?: string | null;
}

export class NetworkService {
  private channel: RealtimeChannel | null = null;
  private pollInterval: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts: number = 0;
  private messageListeners: Set<MessageHandler> = new Set();
  private statusListeners: Set<StatusHandler> = new Set();
  private hasHandledGuestJoin: boolean = false;

  public isConnected: boolean = false;
  public playerId: string = '';
  public playerName: string = '';
  public opponentId: string = '';
  public roomCode: string = '';
  public isHost: boolean = false;

  constructor() {
    let savedId: string | null = null;
    try {
      savedId = sessionStorage.getItem('cara_player_tab_id');
    } catch {
      savedId = null;
    }
    if (!savedId) {
      savedId = 'usr_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 9);
      try {
        sessionStorage.setItem('cara_player_tab_id', savedId);
      } catch {
        // ignore
      }
    }
    this.playerId = savedId;
  }

  // Gerador de código numérico de 6 dígitos único
  public async generateUniqueRoomCode(): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const code = Math.floor(100000 + Math.random() * 900000).toString();
      const { data } = await supabase
        .from('game_rooms')
        .select('room_code, status')
        .eq('room_code', code)
        .maybeSingle();

      if (!data || data.status === 'finished') {
        return code;
      }
    }
    return Math.floor(100000 + Math.random() * 900000).toString();
  }

  // 1. Criar Sala (Host)
  public async createRoom(roomCode: string, playerName: string, config: RoomConfig): Promise<RoomRecord> {
    this.roomCode = roomCode.trim();
    this.playerName = playerName.trim();
    this.isHost = true;
    this.opponentId = '';
    this.hasHandledGuestJoin = false;

    // BLOQUEIO 2: Impossibilitar criar uma sala com o mesmo código de outra que já está ocorrendo
    const { data: existingRoom } = await supabase
      .from('game_rooms')
      .select('room_code, host_id, status')
      .eq('room_code', this.roomCode)
      .maybeSingle();

    if (
      existingRoom &&
      existingRoom.host_id !== this.playerId &&
      (existingRoom.status === 'waiting' || existingRoom.status === 'choosing' || existingRoom.status === 'playing')
    ) {
      throw new Error(`A sala "${this.roomCode}" já existe e está em andamento. Tente novamente para gerar outro código.`);
    }

    const isSecret = Boolean(config.isSecret);
    const rawPassword = config.password ? String(config.password).trim() : null;
    const hashedPassword = rawPassword ? await hashPassword(rawPassword) : null;
    const safeConfig: RoomConfig = { ...config };
    delete safeConfig.password;

    const { data, error } = await supabase
      .from('game_rooms')
      .upsert({
        room_code: this.roomCode,
        host_id: this.playerId,
        host_name: this.playerName,
        config: safeConfig,
        status: 'waiting',
        current_turn: this.playerId,
        current_question: null,
        is_secret: isSecret,
        password: hashedPassword,
        updated_at: new Date().toISOString(),
      })
      .select(SAFE_ROOM_COLUMNS)
      .single();

    if (error || !data) {
      console.error('Erro ao criar sala:', error);
      throw new Error('Falha ao registrar sala no servidor: ' + (error?.message || 'Erro desconhecido'));
    }

    await this.subscribeToRoom(this.roomCode);
    this.startPollingRoom();
    return data as RoomRecord;
  }

  // Obter detalhes rápidos da sala (se existe e se requer senha)
  public async getRoomDetails(roomCode: string): Promise<{ exists: boolean; isSecret: boolean; status: string } | null> {
    const { data: room } = await supabase
      .from('game_rooms')
      .select('room_code, is_secret, status, guest_id')
      .eq('room_code', roomCode.trim())
      .maybeSingle();

    if (!room) return null;
    return {
      exists: true,
      isSecret: Boolean(room.is_secret),
      status: room.status,
    };
  }

  // 2. Entrar em Sala Existente (Guest com suporte a senha e prevenção de corrida)
  public async joinRoom(roomCode: string, playerName: string, passwordInput?: string): Promise<RoomRecord> {
    this.roomCode = roomCode.trim();
    this.playerName = playerName.trim();
    this.isHost = false;
    this.hasHandledGuestJoin = true;

    const { data: room, error: fetchError } = await supabase
      .from('game_rooms')
      .select(SAFE_ROOM_COLUMNS)
      .eq('room_code', this.roomCode)
      .maybeSingle();

    if (fetchError || !room) {
      throw new Error(`A sala "${this.roomCode}" não foi encontrada. Verifique se digitou o código de 6 números corretamente!`);
    }

    this.opponentId = room.host_id;

    if (room.status === 'finished') {
      throw new Error('Esta partida já foi encerrada.');
    }

    // Identificar reconexão legítima em partida em andamento ('choosing' ou 'playing')
    const isHostPlayer = room.host_id === this.playerId;
    const isGuestPlayer = room.guest_id === this.playerId;
    const isDisconnectedPlayer = room.disconnected_player_id === this.playerId;
    const isWithinDisconnectGrace = room.disconnect_expires_at
      ? new Date(room.disconnect_expires_at).getTime() > Date.now()
      : false;

    // Se a sala já está em andamento ou se este jogador já faz parte dela
    const isRoomInProgress = room.status === 'choosing' || room.status === 'playing';
    const isReconnecting = (
      (isRoomInProgress && (
        isHostPlayer ||
        isGuestPlayer ||
        isDisconnectedPlayer ||
        (isWithinDisconnectGrace && (
          (room.disconnected_player_id === room.guest_id && (!room.guest_name || room.guest_name === this.playerName)) ||
          (room.disconnected_player_id === room.host_id && (!room.host_name || room.host_name === this.playerName))
        ))
      )) ||
      (room.status === 'waiting' && isHostPlayer)
    );

    if (isReconnecting) {
      const reconnectingAsHost = isHostPlayer || (room.disconnected_player_id === room.host_id);
      this.isHost = reconnectingAsHost;
      this.opponentId = reconnectingAsHost ? (room.guest_id || '') : room.host_id;

      const updates: any = {
        disconnected_player_id: null,
        disconnect_expires_at: null,
        updated_at: new Date().toISOString(),
      };
      if (reconnectingAsHost) {
        updates.host_id = this.playerId;
        if (this.playerName) updates.host_name = this.playerName;
      } else {
        updates.guest_id = this.playerId;
        if (this.playerName) updates.guest_name = this.playerName;
      }

      await supabase.from('game_rooms').update(updates).eq('room_code', this.roomCode);
      await this.subscribeToRoom(this.roomCode);
      this.send('RECONNECT', {
        playerId: this.playerId,
        playerName: this.playerName,
        isHost: reconnectingAsHost,
      });
      this.startPollingRoom();

      return {
        ...room,
        ...updates,
        isReconnect: true,
        reconnectingAsHost,
      } as any;
    }

    // Se a sala já está em andamento (ou cheia) e o usuário não é nenhum dos jogadores reconectando
    if (isRoomInProgress || (room.guest_id && room.guest_id !== this.playerId)) {
      throw new Error('Esta sala já está em andamento (dois jogadores já estão na partida).');
    }

    // Verificação de Senha no Servidor para Salas Secretas
    if (room.is_secret) {
      if (!passwordInput) {
        const err: any = new Error('Esta sala é secreta e requer uma senha numérica para entrar.');
        err.requiresPassword = true;
        throw err;
      }
      const pwdHash = await hashPassword(passwordInput.trim());
      const { data: verifyRes, error: verifyErr } = await supabase.rpc('verify_and_join_game_room', {
        p_room_code: this.roomCode,
        p_password_hash: pwdHash,
      });
      if (verifyErr || !verifyRes?.ok) {
        throw new Error(verifyRes?.error || 'Senha incorreta! Digite a senha numérica correta desta sala secreta.');
      }
    }

    // ATOMIC UPDATE: Previne corrida se dois jogadores digitarem a senha e tentarem entrar ao mesmo tempo
    const { data: updatedRoom, error: updateError } = await supabase
      .from('game_rooms')
      .update({
        guest_id: this.playerId,
        guest_name: this.playerName,
        status: 'choosing',
        updated_at: new Date().toISOString(),
      })
      .eq('room_code', this.roomCode)
      .eq('status', 'waiting')
      .is('guest_id', null)
      .select(SAFE_ROOM_COLUMNS)
      .maybeSingle();

    if (updateError || !updatedRoom) {
      throw new Error('Esta sala já está em andamento (outro jogador acabou de entrar primeiro).');
    }

    await this.subscribeToRoom(this.roomCode);

    this.send('JOIN', {
      playerId: this.playerId,
      playerName: this.playerName,
      config: updatedRoom.config,
    });

    this.startPollingRoom();
    return updatedRoom as RoomRecord;
  }

  // Buscar Lobbies Públicos Abertos (com limpeza de salas antigas)
  public async getPublicLobbies(): Promise<RoomRecord[]> {
    try {
      // Dispara a limpeza de salas com mais de 10 minutos sem começar
      await supabase.rpc('cleanup_stale_rooms');
    } catch {
      // ignore
    }

    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    const { data, error } = await supabase
      .from('game_rooms')
      .select(SAFE_ROOM_COLUMNS)
      .eq('status', 'waiting')
      .eq('is_secret', false)
      .gte('created_at', tenMinutesAgo)
      .order('created_at', { ascending: false })
      .limit(30);

    if (error || !data) return [];
    return data as RoomRecord[];
  }

  // 3. Reconectar em sala existente (F5 / Refresh)
  public async reconnectRoom(roomCode: string, playerName: string, isHost: boolean): Promise<RoomRecord | null> {
    this.roomCode = roomCode.toUpperCase().trim();
    this.playerName = playerName.trim();
    this.isHost = isHost;

    // Limpa imediatamente qualquer flag de desconexão anterior e atualiza o player_id da aba
    const updates: any = {
      disconnected_player_id: null,
      disconnect_expires_at: null,
      updated_at: new Date().toISOString(),
    };
    if (isHost) {
      updates.host_id = this.playerId;
      if (this.playerName) updates.host_name = this.playerName;
    } else {
      updates.guest_id = this.playerId;
      if (this.playerName) updates.guest_name = this.playerName;
    }

    await supabase
      .from('game_rooms')
      .update(updates)
      .eq('room_code', this.roomCode);

    const { data: room } = await supabase
      .from('game_rooms')
      .select(SAFE_ROOM_COLUMNS)
      .eq('room_code', this.roomCode)
      .maybeSingle();

    if (!room) return null;

    this.opponentId = isHost ? (room.guest_id || '') : room.host_id;

    await this.subscribeToRoom(this.roomCode);
    this.send('RECONNECT', {
      playerId: this.playerId,
      playerName: this.playerName,
      isHost,
    });
    this.startPollingRoom();
    return room as RoomRecord;
  }

  // Atualizar status e pergunta ativa no Supabase
  public async syncRoomState(dataToUpdate: Partial<RoomRecord>) {
    if (!this.roomCode) return;
    try {
      await supabase
        .from('game_rooms')
        .update({
          ...dataToUpdate,
          updated_at: new Date().toISOString(),
        })
        .eq('room_code', this.roomCode);
    } catch (err) {
      console.warn('Erro ao sincronizar estado da sala:', err);
    }
  }

  public async subscribeToRoom(roomCode: string): Promise<void> {
    if (this.channel) {
      try {
        await supabase.removeChannel(this.channel);
      } catch {
        // ignore
      }
      this.channel = null;
    }

    return new Promise((resolve) => {
      this.channel = supabase.channel(`game_room_${roomCode}`, {
        config: { broadcast: { self: false } },
      });

      this.channel.on('broadcast', { event: 'game_message' }, ({ payload }) => {
        if (payload && payload.senderId !== this.playerId) {
          this.messageListeners.forEach((fn) => fn(payload));
        }
      });

      this.channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          this.isConnected = true;
          this.reconnectAttempts = 0;
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.notifyStatus(true);
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          this.isConnected = false;
          this.notifyStatus(false, 'Canal desconectado. Tentando reconectar...');
          this.scheduleReconnect(roomCode);
        }
      });
    });
  }

  private scheduleReconnect(roomCode: string) {
    if (this.reconnectTimer) return;
    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(1.5, this.reconnectAttempts), 8000);
    this.reconnectTimer = window.setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.roomCode === roomCode && !this.isConnected) {
        console.log('[Network] Reconectando canal Realtime...');
        await this.subscribeToRoom(roomCode);
      }
    }, delay);
  }

  public async ensureConnected(roomCode?: string) {
    const code = roomCode || this.roomCode;
    if (!code) return;
    if (!this.channel || !this.isConnected) {
      await this.subscribeToRoom(code);
    }
  }

  private startPollingRoom() {
    if (this.pollInterval) clearInterval(this.pollInterval);

    this.pollInterval = window.setInterval(async () => {
      if (!this.roomCode) return;

      const { data: room, error } = await supabase
        .from('game_rooms')
        .select(SAFE_ROOM_COLUMNS)
        .eq('room_code', this.roomCode)
        .maybeSingle();

      if (error || !room) {
        // Instabilidade temporária de rede do cliente, apenas aguarda o próximo ciclo sem derrubar a partida
        return;
      }

      // CORREÇÃO CRUCIAL 1: Se o banco diz que EU estou desconectado, mas meu cliente está aqui
      // comunicando ativamente com o servidor via polling, limpa imediatamente a flag de desconexão!
      if (room.disconnected_player_id === this.playerId) {
        this.clearPlayerDisconnected(this.roomCode);
      }

      // Encerramento oficial da partida detectado
      if (room.status === 'finished') {
        this.messageListeners.forEach((fn) =>
          fn({
            type: 'ABANDON_GAME',
            senderId: 'system',
            senderName: (this.isHost ? room.guest_name : room.host_name) || 'Oponente',
            payload: { reason: 'finished' },
            timestamp: Date.now(),
          })
        );
        return;
      }

      // CORREÇÃO CRUCIAL 2: Tolerância ampliada de 3 minutos para reconexão (apenas se o oponente realmente sumiu)
      if (
        room.disconnect_expires_at &&
        room.disconnected_player_id &&
        room.disconnected_player_id !== this.playerId
      ) {
        const expiresTime = new Date(room.disconnect_expires_at).getTime();
        if (Date.now() > expiresTime) {
          this.finishRoom(this.roomCode);
          this.messageListeners.forEach((fn) =>
            fn({
              type: 'ABANDON_GAME',
              senderId: 'system',
              senderName: (this.isHost ? room.guest_name : room.host_name) || 'Oponente',
              payload: { reason: 'timeout' },
              timestamp: Date.now(),
            })
          );
          return;
        }
      }

      // Dispara JOIN para o Host se o convidado acabou de entrar
      if (this.isHost && room.guest_id) {
        this.opponentId = room.guest_id;
        if (!this.hasHandledGuestJoin && room.status === 'choosing') {
          this.hasHandledGuestJoin = true;
          this.messageListeners.forEach((fn) =>
            fn({
              type: 'JOIN',
              senderId: room.guest_id!,
              senderName: room.guest_name || 'Oponente',
              payload: { config: room.config },
              timestamp: Date.now(),
            })
          );
        }
      }

      // Sincronização redundante de turno e status caso o broadcast tenha oscilado
      if (room.status === 'playing' && room.current_turn) {
        this.messageListeners.forEach((fn) =>
          fn({
            type: 'SYNC_GAME_STATE',
            senderId: 'system',
            senderName: 'Sistema',
            payload: {
              status: 'playing',
              currentTurnPlayerId: room.current_turn,
              currentQuestion: room.current_question || null,
            },
            timestamp: Date.now(),
          })
        );
      }
    }, 2000);
  }

  public send(type: NetworkMessage['type'], payload: any) {
    if (!this.channel) {
      console.warn('Tentativa de envio sem canal ativo');
      return;
    }

    const message: NetworkMessage = {
      type,
      senderId: this.playerId,
      senderName: this.playerName,
      payload,
      timestamp: Date.now(),
    };

    this.channel.send({
      type: 'broadcast',
      event: 'game_message',
      payload: message,
    });
  }

  public onMessage(fn: MessageHandler): () => void {
    this.messageListeners.add(fn);
    return () => this.messageListeners.delete(fn);
  }

  public onStatus(fn: StatusHandler): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private notifyStatus(connected: boolean, error?: string) {
    this.statusListeners.forEach((fn) => fn(connected, error));
  }

  // Limpeza completa do Storage do Supabase e da Sala
  public async cleanupStorageAndRoom(roomCode: string) {
    if (!roomCode) return;
    try {
      const prefix = `room_${roomCode}`;
      const { data: files } = await supabase.storage
        .from('custom_faces')
        .list(prefix);

      if (files && files.length > 0) {
        const filePaths = files.map((f) => `${prefix}/${f.name}`);
        await supabase.storage.from('custom_faces').remove(filePaths);
      }

      // 1. Tentar deletar via RPC com SECURITY DEFINER
      await supabase.rpc('delete_game_room', {
        p_room_code: roomCode,
        p_player_id: this.playerId || null,
      });

      // 2. Fallback direto
      await supabase.from('game_rooms').delete().eq('room_code', roomCode);
    } catch (err) {
      console.warn('Erro ao limpar storage ou sala:', err);
    }
  }

  // Limpeza em segundo plano enviada quando o usuário fecha ou recarrega a página
  public cleanupStorageAndRoomBeacon(roomCode: string) {
    if (!roomCode) return;
    try {
      const url = `${SUPABASE_URL}/rest/v1/rpc/delete_game_room`;
      const key = SUPABASE_ANON_KEY;
      fetch(url, {
        method: 'POST',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          p_room_code: roomCode,
          p_player_id: this.playerId || null,
        }),
        keepalive: true,
      });
    } catch {
      // ignore
    }
  }

  // Sinaliza desconexão temporária com tolerância de 3 minutos (180 segundos)
  public markPlayerDisconnected(roomCode: string, playerId: string) {
    if (!roomCode || !playerId) return;
    try {
      const url = `${SUPABASE_URL}/rest/v1/game_rooms?room_code=eq.${roomCode}`;
      const key = SUPABASE_ANON_KEY;
      const expiresAt = new Date(Date.now() + 180000).toISOString();
      fetch(url, {
        method: 'PATCH',
        headers: {
          'apikey': key,
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal',
        },
        body: JSON.stringify({
          disconnected_player_id: playerId,
          disconnect_expires_at: expiresAt,
          updated_at: new Date().toISOString(),
        }),
        keepalive: true,
      });
    } catch {
      // ignore
    }
  }

  // Limpa o estado de desconexão quando o jogador retorna dentro de 1 minuto
  public async clearPlayerDisconnected(roomCode: string) {
    if (!roomCode) return;
    try {
      await supabase
        .from('game_rooms')
        .update({
          disconnected_player_id: null,
          disconnect_expires_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq('room_code', roomCode);
    } catch {
      // ignore
    }
  }

  // Encerra oficialmente a partida no Supabase
  public async finishRoom(roomCode: string) {
    if (!roomCode) return;
    try {
      await supabase
        .from('game_rooms')
        .update({
          status: 'finished',
          updated_at: new Date().toISOString(),
        })
        .eq('room_code', roomCode);
    } catch {
      // ignore
    }
  }

  public async disconnect() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.channel) {
      await supabase.removeChannel(this.channel);
      this.channel = null;
    }
    this.isConnected = false;
    this.notifyStatus(false);
  }
}

export const network = new NetworkService();
