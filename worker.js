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

async function photonAuth(headers, raw, secret) {
  const id = headers.get("webhook-id");
  const t = headers.get("webhook-timestamp");
  if (!id || !/^\d{10}$/.test(t) || Math.abs(Date.now()/1000 - Number(t)) > 300) return false;
  const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", decode(secret.replace(/^whsec_/, "")),
    {name:"HMAC", hash:"SHA-256"}, false, ["verify"]);
  const bytes = await new Blob([id + "." + t + ".", raw]).arrayBuffer();
  for (const item of (headers.get("webhook-signature") || "").split(/\s+/)) {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(item)) continue;
    if (await crypto.subtle.verify("HMAC", key, decode(item.slice(3)), bytes)) return true;
  }
  return false;
}

function phone(value) {
  const n = String(value ?? "").replace(/[\s().-]/g,"");
  return /^\+?\d{3,18}$/.test(n) ? n : "";
}

function smsText(part) {
  if (part?.type === "text" && typeof part.text === "string") return part.text;
  if (part?.type === "group" && Array.isArray(part.parts)) return part.parts.map(smsText).join("\n");
  return "（非文本内容，请在 Photon 查看）";
}

async function sms(env, event) {
  const msg = event?.data?.object;
  if (event?.type !== "message.received" || msg?.platform !== "sms" ||
      msg.sentBy?.kind === "agent" || msg.direction === "outbound") return reply(200,"ignored");
  if (!/^[\w-]{1,200}$/.test(msg.id || "")) return reply(400,"invalid message");
  const sender = String(msg.sentBy?.handle ?? "").trim();
  const from = phone(sender) || (/^[\w -]{1,32}$/.test(sender) ? sender : "未知");
  const to = phone(msg.receivedBy?.handle);
  const title = "💬 Photon 短信\n发件人　" + from + (to ? "\n收件人　" + to : "");
  return sendOnce(env, "sms:" + msg.id, {title, text:title + "\n\n" + smsText(msg.content), file:"sms.txt"});
}

function render(data, eventTime) {
  const m = data.metadata || {};
  const vars = data.conversation_initiation_client_data?.dynamic_variables || {};
  const caller = phone(m.phone_call?.external_number) || phone(vars.system__caller_id) || "未知";
  const called = phone(m.phone_call?.agent_number) || phone(vars.system__called_number) || "未知";
  const start = new Date(Number(m.start_time_unix_secs || eventTime)*1000);
  const time = Number.isFinite(+start) ? start.toLocaleString("zh-CN", {
    timeZone:"Asia/Shanghai", hour12:false}) : "未知";
  const secs = m.call_duration_secs;
  const duration = Number.isFinite(secs) ? Math.round(secs) + " 秒" : "未知";
  const title = ["☎️ Photon 来电留言", "来电人　" + caller, "被叫号码　" + called,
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

async function sendOnce(env, id, message) {
  if (pending.has(id)) return reply(503,"processing");
  pending.set(id,true);
  try { return await deliver(env,id,message); }
  finally { pending.delete(id); }
}

async function deliver(env, id, {title, text, file = "transcript.txt"}) {
  if (recent.get(id) > Date.now() || await env.DEDUP?.get(id)) return reply(200,"duplicate");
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
    f.set("caption",title + "\n完整内容见附件");
    f.set("protect_content","true");
    f.set("document",new Blob([text], {type:"text/plain;charset=utf-8"}),file);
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
  const isSMS = path === "/photon";
  if (!isSMS && path !== "/elevenlabs") return reply(404,"not found");
  if (request.method !== "POST") return reply(405,"POST only");
  const required = isSMS ? [env.PHOTON_WEBHOOK_SECRET] : [env.ELEVENLABS_WEBHOOK_SECRET, env.ELEVENLABS_AGENT_ID];
  if (![...required, env.TELEGRAM_BOT_TOKEN,
        env.TELEGRAM_CHAT_ID].every(v => typeof v === "string" && v.trim()) ||
      !/^[1-9]\d*$/.test(env.TELEGRAM_CHAT_ID.trim())) return reply(503,"configuration required");
  const sig = request.headers.get(isSMS ? "webhook-signature" : "ElevenLabs-Signature");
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
  const valid = isSMS ? await photonAuth(request.headers,raw,env.PHOTON_WEBHOOK_SECRET.trim())
    : await authentic(sig,raw,env.ELEVENLABS_WEBHOOK_SECRET.trim());
  if (!valid) return reply(401,"bad signature");
  let event;
  try { event = JSON.parse(new TextDecoder().decode(raw)); }
  catch { return reply(400,"invalid JSON"); }
  if (isSMS) return sms(env,event);
  const d = event?.data;
  if (event?.type !== "post_call_transcription" || d?.agent_id !== env.ELEVENLABS_AGENT_ID.trim()
      || d.metadata?.phone_call?.direction === "outbound") return reply(200,"ignored");
  if (!Array.isArray(d.transcript) || !/^[\w-]{1,200}$/.test(d.conversation_id || "")) {
    return reply(400,"invalid transcript");
  }
  const id = "call:" + d.agent_id + ":" + d.conversation_id;
  return sendOnce(env,id,render(d,event.event_timestamp));
}

export default {
  async fetch(request,env) {
    try { return await handle(request,env); }
    catch { return reply(503,"temporary failure"); }
  }
};
