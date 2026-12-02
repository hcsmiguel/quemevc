# Tá na Cara!

Jogo multiplayer online de dedução em tempo real inspirado no clássico *Cara a Cara*, desenvolvido com React, TypeScript, Vite, Tailwind CSS e Supabase.

## Funcionalidades

- **Multiplayer em tempo real (2 jogadores):** Salas públicas ou privadas com código de acesso e senha opcional, sincronizadas via Supabase Realtime Broadcast + PostgreSQL.
- **Modos de partida:**
  - **Modo Chat:** Perguntas e respostas estruturadas no app com cronômetro de turno configurável.
  - **Modo Call (Voz / Vídeo):** Tabuleiro sincronizado sem bloqueio de perguntas, ideal para jogar em chamada no Discord/WhatsApp/Meet.
- **Baralhos Oficiais e da Comunidade:**
  - Baralho padrão em `public/standard-faces/`, baralhos em destaque e catálogo comunitário (15 a 90 cartas).
  - Editor e recorte de rostos personalizado com envio para Supabase Storage e detecção de duplicatas por hash SHA-256.
- **Contas, Favoritos e Moderação:** Login por usuário/senha (Edge Function + Supabase Auth) ou OAuth (Google/Discord), histórico de partidas, sistema de denúncias e painel administrativo.

## Tecnologias

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, Lucide React
- **Backend / Realtime:** Supabase (Auth, Realtime Channels, PostgreSQL + RLS, Edge Functions, Storage)
- **Deploy:** Vercel (CSP e headers de segurança em `vercel.json`)

## Scripts

```bash
npm install
npm run dev      # Servidor de desenvolvimento em http://localhost:5173
npm run build    # Type-check + build de produção
npm run lint     # Verificação com oxlint
```
