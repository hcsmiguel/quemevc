-- ==============================================================================
-- HARDENING COMPLETO DE SEGURANÇA, RLS, STORAGE E RPCS
-- Arquivo: supabase/pending/13_security_hardening_rls_and_rpcs.sql
-- Execute este script no Supabase SQL Editor (Dashboard -> SQL Editor)
-- para aplicar todas as políticas restritivas de RLS, Storage e privilégios.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. FUNÇÕES DE SEGURANÇA E HARDENING DE search_path
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_admin(user_id_text text DEFAULT NULL::text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid text := auth.uid()::text;
  v_is_admin boolean;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  -- Impede spoofing de user_id_text por chamadas RPC diretas
  IF user_id_text IS NOT NULL AND user_id_text <> v_uid THEN
    RETURN false;
  END IF;

  SELECT is_admin INTO v_is_admin
  FROM public.user_profiles
  WHERE id = v_uid;

  RETURN COALESCE(v_is_admin, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_my_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid text := auth.uid()::text;
  v_res jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT jsonb_build_object(
    'id', id,
    'username', username,
    'email', email,
    'avatar_url', avatar_url,
    'provider', provider,
    'is_admin', is_admin,
    'is_banned', (is_banned AND (banned_until IS NULL OR banned_until > now())),
    'banned_until', banned_until,
    'ban_reason', ban_reason,
    'created_at', created_at
  ) INTO v_res
  FROM public.user_profiles
  WHERE id = v_uid;

  RETURN v_res;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_stale_rooms()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.game_rooms
  WHERE (status = 'waiting' AND created_at < (now() - interval '10 minutes'))
     OR (status = 'choosing' AND created_at < (now() - interval '30 minutes'))
     OR (status = 'finished' AND created_at < (now() - interval '1 hour'));
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_game_room(
  p_room_code text,
  p_player_id text DEFAULT NULL::text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF public.is_admin() THEN
    DELETE FROM public.game_rooms
    WHERE room_code = upper(trim(p_room_code));
    RETURN FOUND;
  END IF;

  IF p_player_id IS NULL OR length(trim(p_player_id)) = 0 THEN
    RETURN false;
  END IF;

  DELETE FROM public.game_rooms
  WHERE room_code = upper(trim(p_room_code))
    AND (host_id = p_player_id OR guest_id = p_player_id);

  RETURN FOUND;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. RPCS DE SALA COM VALIDAÇÃO SERVIDOR (SEM EXPOR SENHA NO SELECT)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.verify_and_join_game_room(
  p_room_code text,
  p_password_hash text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room record;
  v_clean_code text := upper(trim(coalesce(p_room_code, '')));
BEGIN
  IF length(v_clean_code) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Código de sala inválido.');
  END IF;

  SELECT
    room_code, host_id, host_name, guest_id, guest_name,
    config, status, current_turn, current_question,
    created_at, updated_at, is_secret, password,
    disconnected_player_id, disconnect_expires_at
  INTO v_room
  FROM public.game_rooms
  WHERE room_code = v_clean_code;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Sala não encontrada ou encerrada.');
  END IF;

  IF COALESCE(v_room.is_secret, false) = true AND v_room.password IS NOT NULL AND length(v_room.password) > 0 THEN
    IF p_password_hash IS NULL OR (v_room.password <> p_password_hash) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Senha incorreta.');
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'room', jsonb_build_object(
      'room_code', v_room.room_code,
      'host_id', v_room.host_id,
      'host_name', v_room.host_name,
      'guest_id', v_room.guest_id,
      'guest_name', v_room.guest_name,
      'config', v_room.config,
      'status', v_room.status,
      'current_turn', v_room.current_turn,
      'current_question', v_room.current_question,
      'created_at', v_room.created_at,
      'updated_at', v_room.updated_at,
      'is_secret', COALESCE(v_room.is_secret, false),
      'disconnected_player_id', v_room.disconnected_player_id,
      'disconnect_expires_at', v_room.disconnect_expires_at
    )
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. RPC ATÔMICA DE DESTAQUES DA HOME (ADMIN)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_featured_decks_atomic(
  p_deck_ids uuid[] DEFAULT '{}'::uuid[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_idx integer := 1;
  v_deck_id uuid;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Acesso negado: apenas administradores podem alterar os destaques da Home.';
  END IF;

  UPDATE public.saved_decks
  SET is_featured = false, featured_order = 0
  WHERE is_featured = true OR coalesce(featured_order, 0) <> 0;

  IF p_deck_ids IS NOT NULL AND cardinality(p_deck_ids) > 0 THEN
    FOREACH v_deck_id IN ARRAY p_deck_ids
    LOOP
      UPDATE public.saved_decks
      SET is_featured = true, featured_order = v_idx
      WHERE id = v_deck_id;
      v_idx := v_idx + 1;
    END LOOP;
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. RPC DE CONTAGEM E BUSCA (05_functions_count_and_search + search_path)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.count_other_decks_using_face(
  target_face_id text,
  requesting_user_id text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
  v_face_url text;
BEGIN
  SELECT image_url INTO v_face_url
  FROM public.saved_faces
  WHERE id::text = target_face_id
  LIMIT 1;

  SELECT count(*)
  INTO v_count
  FROM public.saved_decks d
  WHERE d.user_id <> requesting_user_id
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(d.cards) AS elem
      WHERE elem->>'id' = target_face_id
         OR (v_face_url IS NOT NULL AND (elem->>'image_url' = v_face_url OR elem->>'imageUrl' = v_face_url))
    );

  RETURN coalesce(v_count, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.find_public_face_by_hash(p_hash text)
RETURNS SETOF public.saved_faces
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT *
  FROM public.saved_faces
  WHERE content_hash = p_hash
    AND is_public = true
    AND coalesce(status, 'active') = 'active'
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.find_public_face_by_normalized_name(p_name text)
RETURNS SETOF public.saved_faces
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'unaccent') THEN
    RETURN QUERY
    SELECT *
    FROM public.saved_faces
    WHERE lower(public.f_unaccent(name)) = lower(public.f_unaccent(trim(p_name)))
      AND is_public = true
      AND coalesce(status, 'active') = 'active'
    ORDER BY created_at ASC
    LIMIT 1;
  ELSE
    RETURN QUERY
    SELECT *
    FROM public.saved_faces
    WHERE lower(trim(name)) = lower(trim(p_name))
      AND is_public = true
      AND coalesce(status, 'active') = 'active'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. ENFORCEMENT DO DONO 'Tá na Cara!' E DESTAQUES (08 + search_path)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.check_face_owner_permission()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (NEW.author_name = 'Tá na Cara!' OR coalesce(NEW.is_official, false) = true) THEN
    IF NOT public.is_admin(auth.uid()::text) THEN
      RAISE EXCEPTION 'Acesso negado: apenas administradores podem atribuir a autoria "Tá na Cara!".';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_face_owner ON public.saved_faces;
CREATE TRIGGER trg_check_face_owner
  BEFORE INSERT OR UPDATE ON public.saved_faces
  FOR EACH ROW
  EXECUTE FUNCTION public.check_face_owner_permission();

CREATE OR REPLACE FUNCTION public.check_deck_owner_and_featured_permission()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (NEW.author_name = 'Tá na Cara!' OR coalesce(NEW.is_official, false) = true) THEN
    IF NOT public.is_admin(auth.uid()::text) THEN
      RAISE EXCEPTION 'Acesso negado: apenas administradores podem criar ou editar baralhos com autoria "Tá na Cara!".';
    END IF;
  END IF;

  IF (coalesce(NEW.is_featured, false) = true OR coalesce(NEW.featured_order, 0) > 0) THEN
    IF (TG_OP = 'INSERT' OR OLD.is_featured IS DISTINCT FROM NEW.is_featured OR OLD.featured_order IS DISTINCT FROM NEW.featured_order) THEN
      IF NOT public.is_admin(auth.uid()::text) THEN
        RAISE EXCEPTION 'Acesso negado: apenas administradores podem definir baralhos em destaque na tela principal.';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_deck_owner_and_featured ON public.saved_decks;
CREATE TRIGGER trg_check_deck_owner_and_featured
  BEFORE INSERT OR UPDATE ON public.saved_decks
  FOR EACH ROW
  EXECUTE FUNCTION public.check_deck_owner_and_featured_permission();

-- ------------------------------------------------------------------------------
-- 6. RLS ESTRITO EM TODAS AS TABELAS PÚBLICAS
-- ------------------------------------------------------------------------------

-- 6.1 admin_roles (antes sem RLS!)
ALTER TABLE public.admin_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow admin read admin_roles" ON public.admin_roles;
CREATE POLICY "Allow admin read admin_roles"
  ON public.admin_roles FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- 6.2 user_profiles (protege email, ban_reason, banned_by)
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read user_profiles" ON public.user_profiles;
DROP POLICY IF EXISTS "Allow own or admin read user_profiles" ON public.user_profiles;
CREATE POLICY "Allow own or admin read user_profiles"
  ON public.user_profiles FOR SELECT
  TO authenticated
  USING (id = auth.uid()::text OR public.is_admin());

-- 6.3 saved_decks (somente dono autenticado ou admin modifica; leitura restrita a público/próprio/admin)
ALTER TABLE public.saved_decks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow public read saved_decks" ON public.saved_decks;
DROP POLICY IF EXISTS "Allow public insert saved_decks" ON public.saved_decks;
DROP POLICY IF EXISTS "Allow public update saved_decks" ON public.saved_decks;
DROP POLICY IF EXISTS "Allow public delete saved_decks" ON public.saved_decks;

CREATE POLICY "Allow read public or own saved_decks"
  ON public.saved_decks FOR SELECT
  TO public
  USING (
    (is_public = true AND coalesce(is_hidden, false) = false)
    OR user_id = auth.uid()::text
    OR public.is_admin()
  );

CREATE POLICY "Allow authenticated insert own saved_decks"
  ON public.saved_decks FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "Allow authenticated update own saved_decks"
  ON public.saved_decks FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin())
  WITH CHECK (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "Allow authenticated delete own saved_decks"
  ON public.saved_decks FOR DELETE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

-- 6.4 saved_faces (somente dono autenticado ou admin modifica; leitura restrita a público/próprio/admin)
ALTER TABLE public.saved_faces ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow public select saved_faces" ON public.saved_faces;
DROP POLICY IF EXISTS "Allow public insert saved_faces" ON public.saved_faces;
DROP POLICY IF EXISTS "Allow public update saved_faces" ON public.saved_faces;
DROP POLICY IF EXISTS "Allow public delete saved_faces" ON public.saved_faces;

CREATE POLICY "Allow read public or own saved_faces"
  ON public.saved_faces FOR SELECT
  TO public
  USING (
    (is_public = true AND coalesce(is_hidden, false) = false)
    OR user_id = auth.uid()::text
    OR public.is_admin()
  );

CREATE POLICY "Allow authenticated insert own saved_faces"
  ON public.saved_faces FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "Allow authenticated update own saved_faces"
  ON public.saved_faces FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin())
  WITH CHECK (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "Allow authenticated delete own saved_faces"
  ON public.saved_faces FOR DELETE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

-- 6.5 user_saved_faces & user_saved_decks (referências salvas)
ALTER TABLE public.user_saved_faces ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "user_saved_faces_select" ON public.user_saved_faces;
DROP POLICY IF EXISTS "user_saved_faces_insert" ON public.user_saved_faces;
DROP POLICY IF EXISTS "user_saved_faces_delete" ON public.user_saved_faces;

CREATE POLICY "user_saved_faces_select"
  ON public.user_saved_faces FOR SELECT
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "user_saved_faces_insert"
  ON public.user_saved_faces FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid()::text);

CREATE POLICY "user_saved_faces_delete"
  ON public.user_saved_faces FOR DELETE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

ALTER TABLE public.user_saved_decks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "user_saved_decks_select" ON public.user_saved_decks;
DROP POLICY IF EXISTS "user_saved_decks_insert" ON public.user_saved_decks;
DROP POLICY IF EXISTS "user_saved_decks_delete" ON public.user_saved_decks;

CREATE POLICY "user_saved_decks_select"
  ON public.user_saved_decks FOR SELECT
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "user_saved_decks_insert"
  ON public.user_saved_decks FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid()::text);

CREATE POLICY "user_saved_decks_delete"
  ON public.user_saved_decks FOR DELETE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

-- 6.6 custom_decks (exigia INSERT WITH CHECK true para public)
ALTER TABLE public.custom_decks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can create custom decks" ON public.custom_decks;
CREATE POLICY "Users can create custom decks"
  ON public.custom_decks FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

-- 6.7 content_reports (somente admins leem denúncias; autenticados ou anônimos enviam denúncia própria)
ALTER TABLE public.content_reports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow select content_reports" ON public.content_reports;
DROP POLICY IF EXISTS "Allow public insert to content_reports" ON public.content_reports;

CREATE POLICY "Allow admin select content_reports"
  ON public.content_reports FOR SELECT
  TO authenticated
  USING (public.is_admin());

CREATE POLICY "Allow insert content_reports"
  ON public.content_reports FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    reporter_user_id IS NULL
    OR reporter_user_id = auth.uid()::text
  );

-- 6.8 match_history (somente próprio usuário lê/insere/deleta seu histórico)
ALTER TABLE public.match_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow public read match_history" ON public.match_history;
DROP POLICY IF EXISTS "Allow public insert match_history" ON public.match_history;

CREATE POLICY "Allow own select match_history"
  ON public.match_history FOR SELECT
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

CREATE POLICY "Allow own insert match_history"
  ON public.match_history FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid()::text);

CREATE POLICY "Allow own delete match_history"
  ON public.match_history FOR DELETE
  TO authenticated
  USING (user_id = auth.uid()::text OR public.is_admin());

-- 6.9 STORAGE custom_faces (remove delete/update público irrestrito)
DROP POLICY IF EXISTS "Allow Upload custom_faces" ON storage.objects;
DROP POLICY IF EXISTS "Allow Update custom_faces" ON storage.objects;
DROP POLICY IF EXISTS "Allow Delete custom_faces" ON storage.objects;

CREATE POLICY "Allow Authenticated or Room Upload custom_faces"
  ON storage.objects FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    bucket_id = 'custom_faces'
    AND (
      (auth.role() = 'authenticated' AND (name LIKE 'user_' || auth.uid()::text || '/%' OR name LIKE 'room_%' OR public.is_admin()))
      OR (auth.role() = 'anon' AND name LIKE 'room_%')
    )
  );

CREATE POLICY "Allow Owner Update custom_faces"
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'custom_faces'
    AND (name LIKE 'user_' || auth.uid()::text || '/%' OR public.is_admin())
  )
  WITH CHECK (
    bucket_id = 'custom_faces'
    AND (name LIKE 'user_' || auth.uid()::text || '/%' OR public.is_admin())
  );

CREATE POLICY "Allow Owner or Room Delete custom_faces"
  ON storage.objects FOR DELETE
  TO anon, authenticated
  USING (
    bucket_id = 'custom_faces'
    AND (
      (auth.role() = 'authenticated' AND (name LIKE 'user_' || auth.uid()::text || '/%' OR public.is_admin()))
      OR (name LIKE 'room_%')
    )
  );

-- ------------------------------------------------------------------------------
-- 7. PRIVILÉGIOS DE EXECUÇÃO EM FUNÇÕES LEGADAS
-- ------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.register_app_user(text, text) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.authenticate_app_user(text, text) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.verify_and_join_game_room(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_featured_decks_atomic(uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_game_room(text, text) TO anon, authenticated;
