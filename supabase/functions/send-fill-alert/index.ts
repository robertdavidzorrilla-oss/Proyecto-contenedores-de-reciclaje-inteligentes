// @ts-nocheck
// supabase/functions/send-fill-alert/index.ts
// ------------------------------------------------------------------------------
// RECY_SENSE - Edge Function de alertas de llenado por correo
// Universidad Central del Este (UCE)
// ------------------------------------------------------------------------------
// Se ejecuta en el entorno Deno de Supabase y es invocada por un Database
// Webhook en INSERT sobre public.lecturas_sensores. Evalúa el nivel de llenado
// y envía el correo a los administradores usando la API de Brevo.
//
// Importante: funciona aunque la consola web esté cerrada. El ESP32 no guarda
// credenciales de correo; solo escribe en Supabase.
//
// Secretos requeridos (supabase secrets set ...):
//   BREVO_API_KEY            -> API key transaccional de Brevo
//   BREVO_SENDER_EMAIL       -> remitente verificado en Brevo
//   BREVO_SENDER_NAME        -> nombre visible (opcional)
//   ALERT_WEBHOOK_SECRET     -> secreto compartido con el Database Webhook
//   ALERT_THRESHOLD          -> umbral de alerta (opcional, 85)
//   ALERT_RESET_THRESHOLD    -> nivel para rearmar (opcional, 80)
//   ALERT_RETRY_COOLDOWN_SECONDS -> cooldown de reintento (opcional, 60)
//   ALERT_FALLBACK_EMAIL     -> destinatario de respaldo si no hay admins
// ------------------------------------------------------------------------------

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const WASTE_LABELS: Record<string, string> = {
  paper: "Papel",
  cardboard: "Cartón",
  plastic: "Plástico",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizeWaste(raw: unknown): string {
  const value = String(raw ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (value.includes("carton") || value.includes("cardboard")) return "cardboard";
  if (value.includes("plastic")) return "plastic";
  return "paper";
}

function normalizeLocation(raw: unknown): string {
  const value = String(raw ?? "").toLowerCase();
  return value.includes("biblio") ? "biblioteca" : "laboratorios";
}

function locationLabel(location: string): string {
  return location === "biblioteca" ? "Biblioteca" : "Laboratorios";
}

function formatDateRD(dateInput?: unknown): string {
  try {
    const date = dateInput ? new Date(String(dateInput)) : new Date();
    const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
    return safeDate.toLocaleString("es-DO", {
      timeZone: "America/Santo_Domingo",
      dateStyle: "full",
      timeStyle: "short",
    });
  } catch {
    return new Date().toISOString();
  }
}

function buildEmail(
  waste: string,
  level: number,
  location: string,
  threshold: number,
  readingDate?: unknown,
) {
  const label = WASTE_LABELS[waste] ?? waste;
  const locLabel = locationLabel(location);
  const fecha = formatDateRD(readingDate);
  const subject = `⚠️ ALERTA DE LLENADO CRÍTICO (${level}%) - ${label} en ${locLabel}`;

  const textContent = `
RecySense - Consola Ambiental UCE
=====================================================
ALERTA DE VACIADO PRIORITARIO DE RESIDUOS
=====================================================
Estimado equipo de gestión y mantenimiento de la Universidad Central del Este:

Se notifica que el compartimento de ${label.toUpperCase()} ha alcanzado el ${level}% de su capacidad en la estación de ${locLabel}.

El residuo está llenándose y debe ser prontamente vaciado para evitar desbordamientos y garantizar la continuidad del punto de recolección.

Detalles del sensor:
• Página: RecySense - Consola Ambiental
• Tipo de residuo: ${label}
• Nivel de llenado: ${level}% (Umbral límite: ${threshold}%)
• Ubicación: ${locLabel}
• Fecha y hora: ${fecha}

Por favor, proceda a la ruta de recolección correspondiente.

--
RecySense · Universidad Central del Este (UCE)
Este mensaje fue generado automáticamente por el sistema IoT.
  `.trim();

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
            <tr>
              <td style="background:#dc2626;padding:20px 24px;">
                <p style="margin:0;color:#ffffff;font-size:13px;letter-spacing:1px;text-transform:uppercase;">RecySense · Consola Ambiental UCE</p>
                <h1 style="margin:6px 0 0;color:#ffffff;font-size:21px;line-height:1.3;">⚠️ Alerta de llenado crítico</h1>
              </td>
            </tr>
            <tr>
              <td style="padding:24px;">
                <p style="margin:0 0 14px;font-size:15px;line-height:1.6;">Estimado equipo de gestión y mantenimiento de la Universidad Central del Este:</p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
                  El compartimento de <strong>${label.toUpperCase()}</strong> ha alcanzado el
                  <strong style="color:#dc2626;">${level}%</strong> de su capacidad en la estación de
                  <strong>${locLabel}</strong>.
                </p>
                <p style="margin:0 0 20px;font-size:15px;line-height:1.6;">
                  El residuo debe ser prontamente vaciado para evitar desbordamientos y garantizar la continuidad del punto de recolección.
                </p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                  <tr>
                    <td style="padding:16px 18px;font-size:14px;line-height:1.8;">
                      <div><span style="color:#64748b;">Tipo de residuo:</span> <strong>${label}</strong></div>
                      <div><span style="color:#64748b;">Nivel de llenado:</span> <strong>${level}%</strong> <span style="color:#64748b;">(umbral ${threshold}%)</span></div>
                      <div><span style="color:#64748b;">Ubicación:</span> <strong>${locLabel}</strong></div>
                      <div><span style="color:#64748b;">Fecha y hora:</span> <strong>${fecha}</strong></div>
                    </td>
                  </tr>
                </table>
                <p style="margin:20px 0 0;font-size:15px;line-height:1.6;">Por favor, proceda a la ruta de recolección correspondiente.</p>
              </td>
            </tr>
            <tr>
              <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:14px 24px;">
                <p style="margin:0;font-size:11px;color:#94a3b8;line-height:1.5;">
                  RecySense · Universidad Central del Este (UCE)<br>
                  Este mensaje fue generado automáticamente por el sistema IoT.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
  `.trim();

  return { subject, textContent, htmlContent };
}

async function sendWithBrevo(
  apiKey: string,
  sender: { name: string; email: string },
  to: string,
  subject: string,
  htmlContent: string,
  textContent: string,
): Promise<{ ok: boolean; detail?: string }> {
  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender,
        to: [{ email: to }],
        subject,
        htmlContent,
        textContent,
      }),
    });

    if (!res.ok) {
      const detail = await res.text();
      return { ok: false, detail: `${res.status} ${detail.slice(0, 350)}` };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Método no permitido" }, 405);
  }

  // 1. Validar el secreto compartido con el Database Webhook.
  const expectedSecret = Deno.env.get("ALERT_WEBHOOK_SECRET") ?? "";
  if (expectedSecret) {
    const received = req.headers.get("x-webhook-secret") ?? "";
    if (received !== expectedSecret) {
      return jsonResponse({ error: "No autorizado" }, 401);
    }
  }

  // 2. Leer configuración.
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const brevoKey = Deno.env.get("BREVO_API_KEY") ?? "";
  const senderEmail = Deno.env.get("BREVO_SENDER_EMAIL") ?? "";
  const senderName = Deno.env.get("BREVO_SENDER_NAME") ?? "RecySense UCE";
  const threshold = Number(Deno.env.get("ALERT_THRESHOLD") ?? 85);
  const resetThreshold = Number(Deno.env.get("ALERT_RESET_THRESHOLD") ?? 80);
  const retryCooldown = Number(
    Deno.env.get("ALERT_RETRY_COOLDOWN_SECONDS") ?? 60,
  );
  const fallbackEmail = Deno.env.get("ALERT_FALLBACK_EMAIL") ?? "";

  if (!supabaseUrl || !serviceKey) {
    return jsonResponse({ error: "Faltan credenciales de Supabase" }, 500);
  }
  if (!brevoKey || !senderEmail) {
    return jsonResponse({ error: "Faltan credenciales de Brevo" }, 500);
  }

  // 3. Parsear el payload del webhook (o una lectura directa para pruebas).
  let payload: any;
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ error: "JSON inválido" }, 400);
  }

  const record = payload?.record ?? payload?.new ?? payload;
  const rawLevel = record?.nivel_llenado;
  const parsedLevel = Number(rawLevel);

  if (rawLevel === null || rawLevel === undefined || !Number.isFinite(parsedLevel)) {
    return jsonResponse({ success: true, skipped: true, reason: "sin_nivel_llenado" });
  }

  // Normalizar valores fuera de rango para evitar correos con datos inválidos.
  const level = Math.min(100, Math.max(0, parsedLevel));

  const waste = normalizeWaste(record?.tipo_residuo);
  const location = normalizeLocation(record?.ubicacion);

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 4. Reclamar la alerta de forma atómica (anti-duplicados).
  const { data: claimed, error: claimError } = await supabase.rpc(
    "reclamar_alerta_llenado",
    {
      p_tipo_residuo: waste,
      p_ubicacion: location,
      p_nivel: level,
      p_umbral: threshold,
      p_reset: resetThreshold,
      p_cooldown_segundos: retryCooldown,
    },
  );

  if (claimError) {
    console.error("Error reclamando alerta:", claimError);
    return jsonResponse({ error: claimError.message }, 500);
  }

  if (!claimed) {
    return jsonResponse({
      success: true,
      skipped: true,
      reason: "sin_cruce_de_umbral_o_cooldown",
      waste,
      location,
      level,
    });
  }

  // 5. Obtener administradores.
  const { data: admins, error: adminsError } = await supabase
    .from("profiles")
    .select("email, role")
    .eq("role", "Administrador");

  if (adminsError) {
    console.error("Error leyendo administradores:", adminsError);
  }

  const recipientSet = new Set<string>();
  for (const admin of admins ?? []) {
    if (admin?.email) recipientSet.add(String(admin.email).trim());
  }
  if (recipientSet.size === 0 && fallbackEmail) {
    recipientSet.add(fallbackEmail.trim());
  }

  const recipients = Array.from(recipientSet).filter((email) =>
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );

  if (recipients.length === 0) {
    // Rearmar para reintentar más adelante si todavía no hay administradores.
    await supabase.rpc("liberar_alerta_llenado", {
      p_tipo_residuo: waste,
      p_ubicacion: location,
    });

    await supabase.from("alertas_llenado_log").insert({
      tipo_residuo: waste,
      ubicacion: location,
      nivel_llenado: level,
      umbral: threshold,
      estado: "error",
      destinatarios: 0,
      proveedor: "brevo",
      error: "No hay administradores con correo registrado",
    });
    return jsonResponse({
      success: false,
      reason: "sin_destinatarios",
      waste,
      location,
      level,
    });
  }

  // 6. Enviar un correo por administrador (no expone direcciones entre ellos).
  const email = buildEmail(waste, level, location, threshold, record?.created_at);
  const errors: string[] = [];
  let sent = 0;

  for (const to of recipients) {
    const result = await sendWithBrevo(
      brevoKey,
      { name: senderName, email: senderEmail },
      to,
      email.subject,
      email.htmlContent,
      email.textContent,
    );

    if (result.ok) sent++;
    else errors.push(`${to}: ${result.detail}`);
  }

  // 7. Registrar auditoría y decidir si se reintenta.
  if (sent === 0) {
    await supabase.rpc("liberar_alerta_llenado", {
      p_tipo_residuo: waste,
      p_ubicacion: location,
    });

    await supabase.from("alertas_llenado_log").insert({
      tipo_residuo: waste,
      ubicacion: location,
      nivel_llenado: level,
      umbral: threshold,
      estado: "error",
      destinatarios: recipients.length,
      proveedor: "brevo",
      error: errors.join(" | ").slice(0, 2000),
    });

    return jsonResponse(
      { success: false, reason: "fallo_envio", errors },
      502,
    );
  }

  await supabase.from("alertas_llenado_log").insert({
    tipo_residuo: waste,
    ubicacion: location,
    nivel_llenado: level,
    umbral: threshold,
    estado: "enviado",
    destinatarios: sent,
    proveedor: "brevo",
    error: errors.length ? errors.join(" | ").slice(0, 2000) : null,
  });

  return jsonResponse({
    success: true,
    sent,
    total: recipients.length,
    waste,
    location,
    level,
    errors,
  });
});
