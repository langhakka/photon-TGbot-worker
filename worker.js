// Cloudflare Workers, ES module. No third-party packages or Photon API key.
const utf8 = new TextEncoder();
const recent = new Map();
const pending = new Map();
const reply = (status, text) => new Response(text, {status, headers: {"Cache-Control":"no-store"}});

async function authentic(header, raw, secret) {
  const fields = (header || "").split(",").map(x => x.trim());
  const t = fields.find(x => /^t=\d{10}$/.test(x))?.slice(2);
  if (!t || Math.abs(Date.now()/1000 - Number(t)) > 1800) return false;
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret),
    {name:"HMAC", hash:"SHA-256"}, false, ["verify"]);
  const prefix = utf8.encode(t + ".");
  const signed = new Uint8Array(prefix.length + raw.length);
  signed.set(prefix);
  signed.set(raw, prefix.length);
  for (const part of fields) {
    if (!/^v0=[0-9a-f]{64}$/i.test(part)) continue;
    const mac = Uint8Array.from(part.slice(3).match(/../g), x => parseInt(x,16));
    if (await crypto.subtle.verify("HMAC", key, mac, signed)) return true;
  }
  return false;
}

function render(data, eventTime) {
  const m = data.metadata || {};
  const vars = data.conversation_initiation_client_data?.dynamic_variables || {};
  const number = String(m.phone_call?.external_number || vars.system__caller_id || "");
  const caller = /^\+?\d{4,18}$/.test(number) ? "尾号 " + number.slice(-4) : "未知";
  const start = new Date(Number(m.start_time_unix_secs || eventTime)*1000);
  const time = Number.isFinite(+start) ? start.toLocaleString("zh-CN", {
    timeZone:"Asia/Shanghai", hour12:false}) : "未知";
  const secs = m.call_duration_secs;
  const duration = Number.isFinite(secs) ? Math.round(secs) + " 秒" : "未知";
  const title = ["☎️ Photon 来电留言", "来电人　" + caller,
    "北京时间　" + time, "通话时长　" + duration].join("\n");
  const lines = [];
  for (const turn of data.transcript) {
    if (!["agent","user"].includes(turn?.role) || typeof turn.message !== "string") continue;
    const msg = turn.message.trim();
    if (msg) lines.push((turn.role === "agent" ? "AI：" : "来电人：") +
      msg.replace(/\r?\n/g,"\n　"));
  }
  const summary = data.analysis?.transcript_summary;
  const intro = typeof summary === "string" && summary.trim() ? "AI 摘要\n" + summary.trim() + "\n\n" : "";
  const text = title + "\n\n" + intro + "通话转写\n" + (lines.join("\n") || "本次通话没有可用的转写。");
  return {title, text};
}

async function deliver(env, data, eventTime, id) {
  if (recent.get(id) > Date.now() || await env.DEDUP?.get(id)) return reply(200,"duplicate");
  const {title, text} = render(data,eventTime);
  const chat = env.TELEGRAM_CHAT_ID.trim();
  const base = "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN.trim() + "/";
  const options = {method:"POST", redirect:"error", signal:AbortSignal.timeout(8500)};
  let method;
  if (text.length <= 4000) {
    method = "sendMessage";
    options.headers = {"Content-Type":"application/json"};
    options.body = JSON.stringify({chat_id:chat, text, protect_content:true,
      link_preview_options:{is_disabled:true}});
  } else {
    method = "sendDocument";
    const f = new FormData();
    f.set("chat_id",chat);
    f.set("caption",title + "\n完整转写见附件");
    f.set("protect_content","true");
    f.set("document",new Blob([text], {type:"text/plain;charset=utf-8"}),"transcript.txt");
    options.body = f;
  }
  const result = await fetch(base + method, options);
  if (!result.ok || (await result.json()).ok !== true) return reply(502,"delivery failed");
  if (recent.size >= 1000) recent.delete(recent.keys().next().value);
  recent.set(id, Date.now()+86400000);
  if (env.DEDUP) {
    try { await env.DEDUP.put(id,"1",{expirationTtl:86400}); }
    catch { console.warn("Deduplication storage unavailable after delivery"); }
  }
  return reply(200,"sent");
}

async function handle(request, env) {
  const path = new URL(request.url).pathname;
  if (path === "/health" && request.method === "GET") return reply(200,"ok");
  if (path !== "/elevenlabs") return reply(404,"not found");
  if (request.method !== "POST") return reply(405,"POST only");
  if (![env.ELEVENLABS_WEBHOOK_SECRET, env.ELEVENLABS_AGENT_ID, env.TELEGRAM_BOT_TOKEN,
        env.TELEGRAM_CHAT_ID].every(v => typeof v === "string" && v.trim()) ||
      !/^[1-9]\d*$/.test(env.TELEGRAM_CHAT_ID.trim())) return reply(503,"configuration required");
  const sig = request.headers.get("ElevenLabs-Signature");
  if (!sig) return reply(401,"missing signature");
  const max = 4*1024*1024;
  if (Number(request.headers.get("Content-Length")) > max) return reply(413,"too large");
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel(); return reply(413,"too large"); }
      chunks.push(value);
    }
  }
  const raw = new Uint8Array(await new Blob(chunks).arrayBuffer());
  if (!await authentic(sig,raw,env.ELEVENLABS_WEBHOOK_SECRET.trim())) return reply(401,"bad signature");
  let event;
  try { event = JSON.parse(new TextDecoder().decode(raw)); }
  catch { return reply(400,"invalid JSON"); }
  const d = event?.data;
  if (event?.type !== "post_call_transcription" || d?.agent_id !== env.ELEVENLABS_AGENT_ID.trim()
      || d.metadata?.phone_call?.direction === "outbound") return reply(200,"ignored");
  if (!Array.isArray(d.transcript) || !/^[\w-]{1,200}$/.test(d.conversation_id || "")) {
    return reply(400,"invalid transcript");
  }
  const id = "call:" + d.agent_id + ":" + d.conversation_id;
  if (pending.has(id)) return reply(503,"processing");
  pending.set(id,true);
  try { return await deliver(env,d,event.event_timestamp,id); }
  finally { pending.delete(id); }
}

export default {
  async fetch(request,env) {
    try { return await handle(request,env); }
    catch { return reply(503,"temporary failure"); }
  }
};
