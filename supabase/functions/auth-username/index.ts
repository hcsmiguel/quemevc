import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function makeSyntheticEmail(username: string): Promise<string> {
  const hash = await sha256Hex(username.trim().toLowerCase());
  return `u_${hash.slice(0, 24)}@users.tanacara.internal`;
}

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Método não permitido." }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

    if (!supabaseUrl || !serviceRoleKey || !anonKey) {
      return jsonResponse({ error: "Configuração do servidor incompleta." }, 500);
    }

    const body = await req.json().catch(() => ({}));
    const action = body?.action;
    const rawUsername = typeof body?.username === "string" ? body.username : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const cleanUser = rawUsername.trim();

    if (cleanUser.length < 3 || cleanUser.length > 24) {
      return jsonResponse({ error: "O nome de usuário deve ter entre 3 e 24 caracteres." }, 400);
    }

    if (password.length < 4 || password.length > 72) {
      return jsonResponse({ error: "A senha deve ter entre 4 e 72 caracteres." }, 400);
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const supabasePublic = createClient(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const syntheticEmail = await makeSyntheticEmail(cleanUser);

    if (action === "register") {
      const [{ data: existingProfile }, { data: existingLegacy }] = await Promise.all([
        supabaseAdmin
          .from("user_profiles")
          .select("id")
          .ilike("username", cleanUser)
          .limit(1)
          .maybeSingle(),
        supabaseAdmin
          .from("app_users")
          .select("id")
          .ilike("username", cleanUser)
          .limit(1)
          .maybeSingle(),
      ]);

      if (existingProfile || existingLegacy) {
        return jsonResponse({ error: "Este nome de usuário já está em uso." }, 409);
      }

      const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email: syntheticEmail,
        password,
        email_confirm: true,
        user_metadata: {
          username: cleanUser,
          full_name: cleanUser,
          auth_provider: "username",
        },
      });

      if (createErr || !created.user) {
        return jsonResponse({ error: createErr?.message || "Erro ao criar conta." }, 400);
      }

      const newProfile = {
        id: created.user.id,
        username: cleanUser,
        email: null,
        avatar_url: null,
        provider: "email",
        is_admin: false,
        is_banned: false,
      };

      await supabaseAdmin.from("user_profiles").upsert(newProfile, { onConflict: "id" });

      const { data: signInData, error: signInErr } = await supabasePublic.auth.signInWithPassword({
        email: syntheticEmail,
        password,
      });

      if (signInErr || !signInData.session) {
        return jsonResponse({ error: "Conta criada, mas falhou ao iniciar sessão." }, 500);
      }

      return jsonResponse({
        user: {
          ...newProfile,
          created_at: created.user.created_at,
        },
        session: {
          access_token: signInData.session.access_token,
          refresh_token: signInData.session.refresh_token,
        },
      });
    }

    if (action === "login") {
      let signInRes = await supabasePublic.auth.signInWithPassword({
        email: syntheticEmail,
        password,
      });

      if (signInRes.error || !signInRes.data.session) {
        const legacyHash = await sha256Hex(password + "_quem_e_vc_salt_2026");
        const { data: legacyUser } = await supabaseAdmin
          .from("app_users")
          .select("id, username, password_hash, created_at")
          .ilike("username", cleanUser)
          .limit(1)
          .maybeSingle();

        if (!legacyUser || legacyUser.password_hash !== legacyHash) {
          return jsonResponse({ error: "Usuário não encontrado ou senha incorreta." }, 401);
        }

        const { error: migrateErr } = await supabaseAdmin.auth.admin.createUser({
          id: legacyUser.id,
          email: syntheticEmail,
          password,
          email_confirm: true,
          user_metadata: {
            username: legacyUser.username,
            full_name: legacyUser.username,
            auth_provider: "username",
          },
        });

        if (migrateErr && !migrateErr.message?.toLowerCase().includes("already")) {
          return jsonResponse({ error: "Erro ao migrar conta para sessão segura." }, 500);
        }

        const { data: existingProf } = await supabaseAdmin
          .from("user_profiles")
          .select("id")
          .eq("id", legacyUser.id)
          .maybeSingle();

        if (!existingProf) {
          await supabaseAdmin.from("user_profiles").insert({
            id: legacyUser.id,
            username: legacyUser.username,
            email: null,
            avatar_url: null,
            provider: "email",
            is_admin: false,
            is_banned: false,
          });
        }

        signInRes = await supabasePublic.auth.signInWithPassword({
          email: syntheticEmail,
          password,
        });

        if (signInRes.error || !signInRes.data.session) {
          return jsonResponse({ error: "Falha ao iniciar sessão." }, 500);
        }
      }

      const authUser = signInRes.data.user!;
      const session = signInRes.data.session!;

      const { data: profile } = await supabaseAdmin
        .from("user_profiles")
        .select("*")
        .eq("id", authUser.id)
        .maybeSingle();

      const isBanned =
        !!profile?.is_banned &&
        (!profile.banned_until || new Date(profile.banned_until) > new Date());

      if (isBanned) {
        return jsonResponse(
          { error: profile?.ban_reason || "Esta conta foi suspensa." },
          403
        );
      }

      return jsonResponse({
        user: {
          id: authUser.id,
          username: profile?.username || cleanUser,
          email: profile?.email || undefined,
          avatar_url: profile?.avatar_url || undefined,
          provider: profile?.provider || "email",
          is_admin: !!profile?.is_admin,
          is_banned: false,
          created_at: profile?.created_at || authUser.created_at,
        },
        session: {
          access_token: session.access_token,
          refresh_token: session.refresh_token,
        },
      });
    }

    return jsonResponse({ error: "Ação inválida." }, 400);
  } catch (err) {
    console.error("Erro em auth-username:", err);
    return jsonResponse({ error: "Erro interno ao autenticar." }, 500);
  }
});
