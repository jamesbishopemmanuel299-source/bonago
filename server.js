const express = require("express");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const ROOT = __dirname;
const DERIV_CLIENT_ID = process.env.DERIV_CLIENT_ID || "";
const DERIV_APP_ID = process.env.DERIV_APP_ID || "";
const DERIV_ACCESS_TOKEN = process.env.DERIV_ACCESS_TOKEN || "";
const DERIV_DEMO_ACCESS_TOKEN = process.env.DERIV_DEMO_ACCESS_TOKEN || "";
const DERIV_REDIRECT_URI = process.env.DERIV_REDIRECT_URI || "https://bonago-1.onrender.com/auth/deriv/callback";
const SESSION_SECRET = process.env.SESSION_SECRET || "";
const DEMO_ONLY = true; // Server-enforced: this deployment cannot authorize Real accounts.
const RENDER_TOKEN_SOURCE = DERIV_ACCESS_TOKEN ? "render-live-token" : (DERIV_DEMO_ACCESS_TOKEN ? "render-demo-fallback" : "oauth-session");

// Deriv PAT requests require the numeric Deriv-App-ID. OAuth tokens do not need it.
function derivHeaders(accessToken, extra = {}, isPat = true) {
  // Deriv requires Deriv-App-ID for PATs only. OAuth access tokens already
  // identify the app; never send the OAuth Client ID as a Deriv-App-ID header.
  return {
    Authorization: "Bearer " + accessToken,
    ...(isPat && DERIV_APP_ID ? { "Deriv-App-ID": DERIV_APP_ID } : {}),
    ...extra
  };
}
const pendingOAuth = new Map();
const sessions = new Map();

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cache-Control", "no-store");
  next();
});

function b64url(value) {
  return Buffer.from(value).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function cookieValue(req, name) {
  const raw = req.headers.cookie || "";
  const part = raw.split(";").map(v => v.trim()).find(v => v.startsWith(name + "="));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : "";
}
function signedCookie(value) {
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
  return value + "." + sig;
}
function verifyCookie(value) {
  const i = value.lastIndexOf(".");
  if (i < 1) return null;
  const raw = value.slice(0, i), sig = value.slice(i + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(raw).digest();
  let actual;
  try { actual = Buffer.from(sig, "base64url"); } catch { return null; }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected) ? raw : null;
}

app.get("/health", (_req, res) => res.status(200).json({
  ok: true,
  service: "BONAGO",
  derivOAuthConfigured: Boolean(DERIV_CLIENT_ID && SESSION_SECRET),
  derivSecretConfigured: Boolean(DERIV_ACCESS_TOKEN || DERIV_DEMO_ACCESS_TOKEN),
  derivLiveTokenConfigured: Boolean(DERIV_ACCESS_TOKEN),
  derivDemoFallbackConfigured: Boolean(DERIV_DEMO_ACCESS_TOKEN),
  tokenSource: RENDER_TOKEN_SOURCE,
  derivAppIdConfigured: Boolean(DERIV_APP_ID),
  mode: "demo-only"
}));

// OAuth client configuration stays on the server. The client ID is public OAuth metadata;
// access tokens and PKCE verifiers are never returned by this endpoint.
app.get("/api/config", (_req, res) => res.json({
  derivOAuthConfigured: Boolean(DERIV_CLIENT_ID && SESSION_SECRET),
  derivAppIdConfigured: Boolean(DERIV_APP_ID),
  derivLiveTokenConfigured: Boolean(DERIV_ACCESS_TOKEN),
  derivDemoFallbackConfigured: Boolean(DERIV_DEMO_ACCESS_TOKEN),
  tokenSource: RENDER_TOKEN_SOURCE,
  mode: "demo-only",
  redirectUri: DERIV_REDIRECT_URI
}));

app.get("/auth/deriv", (req, res) => {
  if (!DERIV_CLIENT_ID || !SESSION_SECRET) {
    return res.status(503).send("BONAGO is not configured. Add DERIV_CLIENT_ID and SESSION_SECRET to Render environment variables.");
  }
  const state = b64url(crypto.randomBytes(32));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  pendingOAuth.set(state, { verifier, createdAt: Date.now() });
  for (const [key, value] of pendingOAuth) if (Date.now() - value.createdAt > 10 * 60 * 1000) pendingOAuth.delete(key);

  const url = new URL("https://auth.deriv.com/oauth2/auth");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", DERIV_CLIENT_ID);
  url.searchParams.set("redirect_uri", DERIV_REDIRECT_URI);
  url.searchParams.set("scope", "trade account_manage");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  res.redirect(url.toString());
});

app.get("/auth/deriv/callback", async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.status(400).send("Deriv authorization was not completed. Return to BONAGO and try again.");
  const pending = pendingOAuth.get(String(state || ""));
  pendingOAuth.delete(String(state || ""));
  if (!code || !pending || Date.now() - pending.createdAt > 10 * 60 * 1000) {
    return res.status(400).send("Deriv sign-in could not be verified. Please restart the connection from BONAGO.");
  }
  try {
    const response = await fetch("https://auth.deriv.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: DERIV_CLIENT_ID,
        code: String(code),
        code_verifier: pending.verifier,
        redirect_uri: DERIV_REDIRECT_URI
      })
    });
    const data = await response.json();
    if (!response.ok || !data.access_token) {
      console.error("Deriv OAuth token exchange failed:", response.status);
      return res.status(502).send("Deriv sign-in could not be completed. Check the registered redirect URL and Client ID in Render.");
    }
    const sessionId = crypto.randomBytes(32).toString("base64url");
    sessions.set(sessionId, { accessToken: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 0) * 1000 });
    res.setHeader("Set-Cookie", "bonago_sid=" + encodeURIComponent(signedCookie(sessionId)) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + Math.max(60, Number(data.expires_in || 0)));
    return res.redirect("/?deriv=connected");
  } catch (e) {
    console.error("Deriv OAuth callback error:", e.message);
    return res.status(502).send("Could not reach Deriv authentication. Please try again.");
  }
});

function getDerivTokenCandidates(req) {
  const candidates = [];
  if (DERIV_ACCESS_TOKEN || DERIV_DEMO_ACCESS_TOKEN) {
    if (DERIV_ACCESS_TOKEN) candidates.push({ accessToken: DERIV_ACCESS_TOKEN, tokenSource: "render-live-token", expiresAt: Number.MAX_SAFE_INTEGER });
    if (DERIV_DEMO_ACCESS_TOKEN) candidates.push({ accessToken: DERIV_DEMO_ACCESS_TOKEN, tokenSource: "render-demo-fallback", expiresAt: Number.MAX_SAFE_INTEGER });
  }
  const sid = verifyCookie(cookieValue(req, "bonago_sid"));
  const session = sid && sessions.get(sid);
  if (session && session.expiresAt > Date.now()) candidates.push({ ...session, tokenSource: "oauth-session" });
  else if (sid) sessions.delete(sid);
  return candidates;
}
function getDerivSession(req) {
  return getDerivTokenCandidates(req)[0] || null;
}

const aiRequestWindows = new Map();
function enforceAiRateLimit(req,res,limit=18){
  const sid=verifyCookie(cookieValue(req,"bonago_sid"));
  const key=sid||req.ip||"unknown";
  const now=Date.now(),windowMs=60*1000;
  const recent=(aiRequestWindows.get(key)||[]).filter(t=>now-t<windowMs);
  if(recent.length>=limit){res.setHeader("Retry-After","60");res.status(429).json({error:"BONAGO AI rate limit reached. Wait one minute before retrying.",code:"AI_RATE_LIMIT"});return false}
  recent.push(now);aiRequestWindows.set(key,recent);
  if(aiRequestWindows.size>500)for(const [k,v] of aiRequestWindows)if(!v.some(t=>now-t<windowMs))aiRequestWindows.delete(k);
  return true;
}

app.get("/api/deriv/accounts", async (req, res) => {
  const candidates = getDerivTokenCandidates(req);
  if (!candidates.length) return res.status(401).json({ error: "Connect your Deriv account first." });
  let lastFailure = null;
  for (const session of candidates) {
    try {
      const response = await fetch("https://api.derivws.com/trading/v1/options/accounts", {
        headers: derivHeaders(session.accessToken, {}, session.tokenSource !== "oauth-session"), signal: AbortSignal.timeout(10000)
      });
      const body = await response.json();
      if (!response.ok) {
        lastFailure = { status: response.status, body };
        console.warn("Deriv token rejected; trying next configured token:", session.tokenSource, response.status);
        continue;
      }
      const raw = body.data?.accounts || body.data || [];
      const accounts = (Array.isArray(raw) ? raw : []).map(account => ({
        account_id: account.account_id || account.id,
        account_type: account.account_type || account.account_category || (account.is_virtual ? "demo" : "real"),
        currency: account.currency || "USD",
        balance: Number(account.balance || 0),
        loginid: account.loginid || account.account_id || account.id,
        is_virtual: account.is_virtual === true || String(account.account_type || account.account_category || "").toLowerCase() === "demo"
      })).filter(account => account.account_id && account.is_virtual);
      if (!accounts.length && candidates.indexOf(session) < candidates.length - 1) {
        console.warn("No Demo accounts found for token; trying next configured token:", session.tokenSource);
        continue;
      }
      return res.json({ accounts, mode: "demo-only", tokenSource: session.tokenSource || "oauth-session", liveTokenConfigured: Boolean(DERIV_ACCESS_TOKEN), demoFallbackConfigured: Boolean(DERIV_DEMO_ACCESS_TOKEN) });
    } catch (error) {
      lastFailure = { error };
      console.warn("Deriv token request failed; trying next configured token:", session.tokenSource, error.message);
    }
  }
  const upstreamStatus = lastFailure?.status || 502;
  const message = lastFailure?.body?.errors?.[0]?.message || "No configured Deriv token could load Demo accounts. Check the live token and Demo fallback in Render.";
  return res.status(upstreamStatus).json({ error: message, code: lastFailure?.body?.errors?.[0]?.code || "DerivTokenUnavailable", upstreamStatus });
});

app.post("/api/deriv/otp", express.json(), async (req, res) => {
  const candidates = getDerivTokenCandidates(req);
  if (!candidates.length) return res.status(401).json({ error: "Your Deriv session has expired. Connect again." });
  const accountId = String(req.body?.accountId || "");
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(accountId)) return res.status(400).json({ error: "Choose a valid Deriv Demo account." });
  try {
    // Match the selected account against each token. If the primary/live token is
    // invalid or does not own this Demo account, try the configured Demo fallback.
    let session = null, selected = null;
    for (const candidate of candidates) {
      const accountsResponse = await fetch("https://api.derivws.com/trading/v1/options/accounts", {
        headers: derivHeaders(candidate.accessToken, {}, candidate.tokenSource !== "oauth-session"), signal: AbortSignal.timeout(10000)
      });
      const accountsBody = await accountsResponse.json();
      if (!accountsResponse.ok) continue;
      const rawAccounts = accountsBody.data?.accounts || accountsBody.data || [];
      const match = (Array.isArray(rawAccounts) ? rawAccounts : []).find(a => String(a.account_id || a.id || "") === accountId);
      if (match) { session = candidate; selected = match; break; }
    }
    if (!selected) return res.status(404).json({ error: "The selected Demo account was not found under the primary or fallback Deriv token." });
    const isVirtual = selected.is_virtual === true || String(selected.account_type || selected.account_category || "").toLowerCase() === "demo";
    if (DEMO_ONLY && !isVirtual) return res.status(403).json({ error: "BONAGO is locked to Demo accounts. Real-account connections are disabled." });
    const response = await fetch("https://api.derivws.com/trading/v1/options/accounts/" + encodeURIComponent(accountId) + "/otp", {
      method: "POST",
      headers: derivHeaders(session.accessToken)
    });
    const body = await response.json();
    if (!response.ok || !body.data?.url) {
      const message = body.errors?.[0]?.message || "Could not create an authenticated Deriv connection.";
      console.error("Deriv OTP API rejected request:", response.status, message);
      return res.status(response.status || 502).json({ error: message, code: body.errors?.[0]?.code || "DerivOTPError", upstreamStatus: response.status });
    }
    return res.json({ url: body.data.url });
  } catch (error) {
    console.error("Deriv OTP request failed:", error.message);
    return res.status(502).json({ error: "Could not reach Deriv authentication service." });
  }
});

app.get("/api/deriv/status", (req, res) => {
  if (DERIV_ACCESS_TOKEN || DERIV_DEMO_ACCESS_TOKEN) return res.json({ connected: true, source: DERIV_ACCESS_TOKEN ? "render-live-token" : "render-demo-fallback", mode: "demo-only", liveTokenConfigured: Boolean(DERIV_ACCESS_TOKEN), demoFallbackConfigured: Boolean(DERIV_DEMO_ACCESS_TOKEN) });
  const sid = verifyCookie(cookieValue(req, "bonago_sid"));
  const session = sid && sessions.get(sid);
  if (!session || session.expiresAt <= Date.now()) {
    if (sid) sessions.delete(sid);
    return res.json({ connected: false });
  }
  res.json({ connected: true });
});

app.post("/auth/deriv/logout", (req, res) => {
  const sid = verifyCookie(cookieValue(req, "bonago_sid"));
  if (sid) sessions.delete(sid);
  res.setHeader("Set-Cookie", "bonago_sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

function groqFailure(status, body) {
  const rawCode = body?.error?.code || body?.error?.type || "";
  const rawMessage = String(body?.error?.message || "No provider detail returned").replace(/[\\r\\n\\t]+/g, " ").slice(0, 240);
  const message = rawMessage.toLowerCase();
  const detail = { providerStatus: status, providerCode: String(rawCode).slice(0, 80), providerMessage: rawMessage };
  if (status === 401 || status === 403) return { status: 503, code: "GROQ_AUTH", message: "Groq rejected GROQ_API_KEY. Check the key in Render Environment and redeploy.", ...detail };
  if (status === 429 || /rate limit|quota|tokens per|requests per/.test(message)) return { status: 503, code: "GROQ_LIMIT", message: "Groq rate limit or account quota reached. Check Groq usage and limits, then retry.", ...detail };
  if (/model/.test(message) || rawCode === "model_not_found") return { status: 503, code: "GROQ_MODEL", message: "Groq model is unavailable or not enabled for this key. Check GROQ_MODEL in Render.", ...detail };
  if (status >= 500) return { status: 503, code: "GROQ_UPSTREAM", message: "Groq is temporarily unavailable. No trade was placed.", ...detail };
  return { status: 503, code: "GROQ_REQUEST", message: "Groq rejected the request. See provider detail for the exact reason.", ...detail };
}
async function groqChat(payload) {
  if (!GROQ_API_KEY) throw Object.assign(new Error("Add GROQ_API_KEY to Render Environment, then redeploy."), { publicCode: "GROQ_KEY_MISSING" });
  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(GROQ_URL, {
        method: "POST",
        headers: { Authorization: "Bearer " + GROQ_API_KEY, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify(payload)
      });
    } catch (error) {
      if (attempt === 0 && (error.name === "TimeoutError" || error.name === "TypeError")) {
        await new Promise(resolve => setTimeout(resolve, 700));
        continue;
      }
      throw Object.assign(new Error(error.name === "TimeoutError" ? "Groq timed out twice. No trade was placed." : "Could not reach Groq. Check Render outbound connectivity. No trade was placed."), { publicCode: "GROQ_NETWORK" });
    }
    if (response.ok) return response.json();
    let body = {};
    try { body = await response.json(); } catch {}
    const failure = groqFailure(response.status, body);
    if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
      const retryAfter = Math.min(2, Math.max(0.5, Number(response.headers.get("retry-after")) || 1));
      await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
      continue;
    }
    throw Object.assign(new Error(failure.message), { publicCode: failure.code, providerStatus: failure.providerStatus, providerCode: failure.providerCode, providerMessage: failure.providerMessage });
  }
  throw Object.assign(new Error("Groq did not respond after retry. No trade was placed."), { publicCode: "GROQ_RETRY" });
}

app.get("/api/ai/status", async (_req, res) => {
  if (!GROQ_API_KEY) return res.status(503).json({ configured: false, healthy: false, provider: "Groq", model: GROQ_MODEL, code: "GROQ_KEY_MISSING", message: "GROQ_API_KEY is missing from Render Environment." });
  try {
    const response = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: "Bearer " + GROQ_API_KEY },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) return res.json({ configured: true, healthy: true, provider: "Groq", model: GROQ_MODEL, message: "Groq connection healthy." });
    let body = {}; try { body = await response.json(); } catch {}
    const failure = groqFailure(response.status, body);
    return res.status(failure.status).json({ configured: true, healthy: false, provider: "Groq", model: GROQ_MODEL, code: failure.code, message: failure.message, providerStatus: failure.providerStatus, providerCode: failure.providerCode, providerMessage: failure.providerMessage });
  } catch (error) {
    return res.status(503).json({ configured: true, healthy: false, provider: "Groq", model: GROQ_MODEL, code: "GROQ_NETWORK", message: "Could not reach Groq. Check Render outbound connectivity." });
  }
});

app.post("/api/ai/analyze", express.json({limit:"32kb"}), async (req,res) => {
 if (!getDerivSession(req)) return res.status(401).json({error:"Connect Deriv Demo first."});
 if (!enforceAiRateLimit(req,res,18)) return;
 const symbol=String(req.body?.symbol||""); const candles=req.body?.candles;
 if (!/^[A-Za-z0-9_]{2,24}$/.test(symbol) || !Array.isArray(candles) || candles.length<20 || candles.length>60) return res.status(400).json({error:"Need 20–60 recent candles."});
 const data=candles.map(c=>({open:Number(c.open),high:Number(c.high),low:Number(c.low),close:Number(c.close)}));
 if(data.some(c=>!Object.values(c).every(Number.isFinite)||c.high<c.low||c.high<Math.max(c.open,c.close)||c.low>Math.min(c.open,c.close))) return res.status(400).json({error:"Invalid candles."});
 try {
  const b=await groqChat({model:GROQ_MODEL,reasoning_effort:"medium",temperature:0.1,max_completion_tokens:500,messages:[{role:"system",content:"Cautious technical analyst. Use only supplied OHLC candles. Never promise profit. Prefer HOLD if evidence is mixed or weak. CALL means up, PUT means down. Confidence 0-100 is only an estimate. Flag high volatility, conflicting momentum or insufficient evidence. Never advise bypassing risk controls."},{role:"user",content:"Analyse one-minute candles for "+symbol+", oldest to newest: "+JSON.stringify(data)}],response_format:{type:"json_schema",json_schema:{name:"bonago_decision",strict:true,schema:{type:"object",properties:{action:{type:"string",enum:["CALL","PUT","HOLD"]},confidence:{type:"integer"},rationale:{type:"string"},risk_flags:{type:"array",items:{type:"string"}}},required:["action","confidence","rationale","risk_flags"],additionalProperties:false}}}});
  const d=JSON.parse(b.choices?.[0]?.message?.content||"{}");
  if(!["CALL","PUT","HOLD"].includes(d.action)||!Number.isInteger(d.confidence)||d.confidence<0||d.confidence>100||typeof d.rationale!=="string"||!Array.isArray(d.risk_flags)) return res.status(502).json({error:"Invalid AI decision. No trade was placed.",code:"GROQ_INVALID_OUTPUT"});
  const entry_price=data[data.length-1].close;
  const recent=data.slice(-12);
  const swingLow=Math.min(...recent.map(c=>c.low));
  const swingHigh=Math.max(...recent.map(c=>c.high));
  let setup={entry_price:null,stop_loss:null,take_profit:null,risk_reward:"1:1.5",setup_note:"Wait for a clearer setup."};
  if(d.action==="CALL"&&entry_price>swingLow){
    const risk=entry_price-swingLow;
    if(risk>0)setup={entry_price:Number(entry_price.toFixed(8)),stop_loss:Number(swingLow.toFixed(8)),take_profit:Number((entry_price+risk*1.5).toFixed(8)),risk_reward:"1:1.5",setup_note:"Illustrative CALL levels from the recent 12-candle swing low. Wait for confirmation."};
  }else if(d.action==="PUT"&&swingHigh>entry_price){
    const risk=swingHigh-entry_price;
    if(risk>0)setup={entry_price:Number(entry_price.toFixed(8)),stop_loss:Number(swingHigh.toFixed(8)),take_profit:Number((entry_price-risk*1.5).toFixed(8)),risk_reward:"1:1.5",setup_note:"Illustrative PUT levels from the recent 12-candle swing high. Wait for confirmation."};
  }
  return res.json({...d,...setup,model:GROQ_MODEL,provider:"Groq"});
 } catch(e) { console.error("Groq analysis failed:", JSON.stringify({code:e.publicCode||"GROQ_FAILURE",providerStatus:e.providerStatus,providerCode:e.providerCode,providerMessage:e.providerMessage||e.message})); return res.status(503).json({error:e.message||"Groq unavailable; no trade placed.",code:e.publicCode||"GROQ_FAILURE",providerStatus:e.providerStatus,providerCode:e.providerCode,providerMessage:e.providerMessage}); }
});

app.post("/api/ai/command", express.json({limit:"8kb"}), async (req,res) => {
  if (!getDerivSession(req)) return res.status(401).json({error:"Connect Deriv Demo first."});
 if (!enforceAiRateLimit(req,res,12)) return;
  const command=String(req.body?.command||"").trim();
  if (!command || command.length>3000) return res.status(400).json({error:"Enter a command under 3,000 characters."});
  try {
    const body=await groqChat({model:GROQ_MODEL,reasoning_effort:"medium",temperature:0.1,max_completion_tokens:500,
      messages:[
        {role:"system",content:"You are BONAGO, a cautious Deriv Demo trading-command parser. Convert the user's command into settings only. Never promise profit. Never select live trading. Never invent market prices or claim to have analysed live candles. Set intent=start ONLY if the user explicitly commands starting/activating/automatically trading now. intent=stop for explicit stop commands. intent=analyze for analyse/check/forecast requests. Otherwise configure. The user may request any exact symbol currently listed by Deriv. Return the requested symbol exactly as written, using a safe symbol identifier (letters, digits, underscore; 2-32 chars). Never invent or silently substitute a symbol. The frontend verifies the symbol against the live Deriv catalogue. timeframe is one-minute candles only (60 seconds). duration_minutes allowed 1,3,5. Stake must be 0.35 to 100, max_trades 1 to 20, loss_limit and profit_target 0.01 to 1000. Use conservative defaults when omitted: R_75, stake 1, duration 1, max_trades 3, loss_limit 3, profit_target 2. Never override user values with larger risk. If unclear, use defaults and explain assumptions. Return only schema."},
        {role:"user",content:command}
      ],
      response_format:{type:"json_schema",json_schema:{name:"bonago_command",strict:true,schema:{type:"object",properties:{
        intent:{type:"string",enum:["configure","start","stop","analyze"]},
        symbol:{type:"string"},
        stake:{type:"number",minimum:0.35,maximum:100},
        duration_minutes:{type:"integer",enum:[1,3,5]},
        max_trades:{type:"integer",minimum:1,maximum:20},
        loss_limit:{type:"number",minimum:0.01,maximum:1000},
        profit_target:{type:"number",minimum:0.01,maximum:1000},
        rationale:{type:"string"}
      },required:["intent","symbol","stake","duration_minutes","max_trades","loss_limit","profit_target","rationale"],additionalProperties:false}}}
    });
    const parsed=JSON.parse(body.choices?.[0]?.message?.content||"{}");
    if(parsed.intent==="start" && !/\b(start|start trading|activate|enable|begin|trade automatically|turn on)\b/i.test(command)) parsed.intent="configure";
    if(parsed.intent==="stop" && !/\b(stop|halt|disable|turn off|emergency)\b/i.test(command)) parsed.intent="configure";
    if(!["configure","start","stop","analyze"].includes(parsed.intent)||!/^[A-Za-z0-9_]{2,32}$/.test(parsed.symbol)||![1,3,5].includes(parsed.duration_minutes)||!Number.isFinite(parsed.stake)||parsed.stake<0.35||parsed.stake>100||!Number.isInteger(parsed.max_trades)||parsed.max_trades<1||parsed.max_trades>20||!Number.isFinite(parsed.loss_limit)||parsed.loss_limit<=0||!Number.isFinite(parsed.profit_target)||parsed.profit_target<=0) return res.status(502).json({error:"The AI returned invalid settings. No changes were made.",code:"GROQ_INVALID_OUTPUT"});
    return res.json({...parsed,model:GROQ_MODEL,mode:"demo-only"});
  } catch(e) { console.error("Groq command parse failed:", JSON.stringify({code:e.publicCode||"GROQ_FAILURE",providerStatus:e.providerStatus,providerCode:e.providerCode,providerMessage:e.providerMessage||e.message})); return res.status(503).json({error:e.message||"AI command service unavailable. No trade was placed.",code:e.publicCode||"GROQ_FAILURE",providerStatus:e.providerStatus,providerCode:e.providerCode,providerMessage:e.providerMessage}); }
});



// Natural-language BONAGO assistant embedded in the website. It can explain
// trading concepts and settings, but this endpoint never places orders.
app.post("/api/ai/chat", express.json({limit:"24kb"}), async (req,res) => {
  if (!enforceAiRateLimit(req,res,20)) return;
  const incoming=Array.isArray(req.body?.messages)?req.body.messages:[];
  const messages=incoming.slice(-12).filter(m=>["user","assistant"].includes(m?.role)&&typeof m?.content==="string")
    .map(m=>({role:m.role,content:m.content.slice(0,4000)}));
  if (!messages.length || messages[messages.length-1].role!=="user") return res.status(400).json({error:"Send a user message."});
  try {
    const result=await groqChat({model:GROQ_MODEL,temperature:0.25,max_completion_tokens:900,messages:[
      {role:"system",content:"You are BONAGO AI, a helpful trading copilot inside the BONAGO app. Explain markets, trading concepts, risk controls and how to use the app. Be concise and honest. Do not claim to have live prices, live market access, account balances or current positions unless supplied in the conversation. Never guarantee profit. BONAGO is demo-only: never encourage or enable live orders. Do not claim to place, modify or close trades. For live market scans, explain that this embedded chat does not fetch live candles; users can use the separate BONAGO Custom GPT Action if they have configured it, or inspect Markets/Trading for live data. Encourage risk management and explain uncertainty."},
      ...messages
    ]});
    const answer=result.choices?.[0]?.message?.content;
    if(typeof answer!=="string"||!answer.trim()) return res.status(502).json({error:"BONAGO AI returned an empty response."});
    return res.json({reply:answer,provider:"Groq",model:GROQ_MODEL,mode:"demo-only"});
  } catch(e) {
    console.error("BONAGO chat failed:",e.publicCode||e.message);
    return res.status(503).json({error:e.message||"BONAGO AI is temporarily unavailable.",code:e.publicCode||"GROQ_FAILURE"});
  }
});

// GPT Actions integration. Set BONAGO_CHATGPT_API_KEY in Render before use.
// The key is checked on the server and is never sent to the browser.
const BONAGO_CHATGPT_API_KEY=process.env.BONAGO_CHATGPT_API_KEY||"";
function requireChatGPTKey(req,res,next){
  if(!BONAGO_CHATGPT_API_KEY) return res.status(503).json({error:"BONAGO ChatGPT integration is not configured. Add BONAGO_CHATGPT_API_KEY to Render Environment."});
  const supplied=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
  const a=Buffer.from(supplied),b=Buffer.from(BONAGO_CHATGPT_API_KEY);
  if(!supplied||a.length!==b.length||!crypto.timingSafeEqual(a,b)) return res.status(401).json({error:"Unauthorized. Configure the BONAGO API key in your GPT Action."});
  next();
}
function derivPublicRequest(payload){
  return new Promise((resolve,reject)=>{
    if(!DERIV_APP_ID||!/^\d+$/.test(DERIV_APP_ID)) return reject(new Error("BONAGO Deriv numeric App ID is not configured."));
    const ws=new WebSocket("wss://ws.derivws.com/websockets/v3?app_id="+encodeURIComponent(DERIV_APP_ID));
    const timer=setTimeout(()=>{try{ws.close()}catch{};reject(new Error("Deriv market-data request timed out."))},12000);
    ws.on("open",()=>ws.send(JSON.stringify({...payload,req_id:1})));
    ws.on("message",raw=>{
      let data;try{data=JSON.parse(raw.toString())}catch{return}
      if(data.req_id!==1&&!data.error)return;
      clearTimeout(timer);try{ws.close()}catch{}
      if(data.error)return reject(new Error(data.error.message||"Deriv market-data request failed."));
      resolve(data);
    });
    ws.on("error",err=>{clearTimeout(timer);reject(new Error("Could not connect to Deriv market data: "+err.message))});
  });
}
app.get("/api/chatgpt/v1/markets",requireChatGPTKey,async(_req,res)=>{
  if(!enforceAiRateLimit(_req,res,30)) return;
  try{
    const data=await derivPublicRequest({active_symbols:"brief",product_type:"basic"});
    const symbols=(data.active_symbols||[]).filter(x=>x.is_trading_suspended!==1).map(x=>({symbol:x.symbol,display_name:x.display_name,market:x.market,submarket:x.submarket})).slice(0,250);
    res.json({mode:"demo-only",provider:"Deriv",symbols});
  }catch(e){res.status(502).json({error:e.message})}
});
app.get("/api/chatgpt/v1/market-scan",requireChatGPTKey,async(req,res)=>{
  if(!enforceAiRateLimit(req,res,12)) return;
  const symbol=String(req.query.symbol||"");
  const granularity=Number(req.query.granularity||60);
  const count=Number(req.query.count||60);
  if(!/^[A-Za-z0-9_]{2,32}$/.test(symbol)) return res.status(400).json({error:"Provide a valid Deriv symbol."});
  if(![60,300,900,3600].includes(granularity)||!Number.isInteger(count)||count<20||count>100) return res.status(400).json({error:"granularity must be 60, 300, 900 or 3600 seconds; count must be 20–100."});
  try{
    const market=await derivPublicRequest({ticks_history:symbol,adjust_start_time:1,count,end:"latest",granularity,style:"candles"});
    const candles=(market.candles||[]).map(c=>({open:Number(c.open),high:Number(c.high),low:Number(c.low),close:Number(c.close),epoch:Number(c.epoch)}));
    if(candles.length<20||candles.some(c=>![c.open,c.high,c.low,c.close].every(Number.isFinite)||c.high<c.low||c.high<Math.max(c.open,c.close)||c.low>Math.min(c.open,c.close))) return res.status(502).json({error:"Deriv returned insufficient or invalid candles."});
    const result=await groqChat({model:GROQ_MODEL,temperature:0.1,max_completion_tokens:600,messages:[
      {role:"system",content:"You are a cautious technical market analyst. Use only supplied OHLC candles. Return BUY, SELL or HOLD. Prefer HOLD if evidence is mixed. Confidence is an estimate, not a probability guarantee. State trend, momentum, support/resistance context and risk flags. Never promise profit or recommend live trading. If signal is HOLD or no valid setup exists, set entry, stop_loss and all take-profit values to 0."},
      {role:"user",content:"Analyse "+symbol+" on "+granularity+"-second candles, oldest to newest: "+JSON.stringify(candles)}
    ],response_format:{type:"json_schema",json_schema:{name:"bonago_market_scan",strict:true,schema:{type:"object",properties:{signal:{type:"string",enum:["BUY","SELL","HOLD"]},confidence:{type:"integer"},trend:{type:"string"},analysis:{type:"string"},risk_flags:{type:"array",items:{type:"string"}},entry:{type:"number"},stop_loss:{type:"number"},take_profit_1:{type:"number"},take_profit_2:{type:"number"},take_profit_3:{type:"number"}},required:["signal","confidence","trend","analysis","risk_flags","entry","stop_loss","take_profit_1","take_profit_2","take_profit_3"],additionalProperties:false}}}});
    const scan=JSON.parse(result.choices?.[0]?.message?.content||"{}");
    if(!["BUY","SELL","HOLD"].includes(scan.signal)||!Number.isInteger(scan.confidence)||scan.confidence<0||scan.confidence>100||!Array.isArray(scan.risk_flags)) return res.status(502).json({error:"AI returned an invalid market scan."});
    res.json({symbol,granularity_seconds:granularity,candles_used:candles.length,latest_candle_epoch:candles[candles.length-1].epoch,mode:"demo-only",provider:"Deriv + Groq",model:GROQ_MODEL,...scan,disclaimer:"Analysis is informational, not a guarantee. Demo only; no order was placed."});
  }catch(e){console.error("ChatGPT market scan failed:",e.message);res.status(502).json({error:e.message||"Market scan failed."})}
});
app.post("/api/chatgpt/v1/chat",requireChatGPTKey,express.json({limit:"16kb"}),async(req,res)=>{
  if(!enforceAiRateLimit(req,res,12)) return;
  const message=String(req.body?.message||"").trim();
  if(!message||message.length>3000)return res.status(400).json({error:"message is required and must be under 3,000 characters."});
  try{
    const out=await groqChat({model:GROQ_MODEL,temperature:0.2,max_completion_tokens:700,messages:[
      {role:"system",content:"You are BONAGO, a demo-only trading copilot. Explain market analysis and trading risk. Do not claim live data unless it is supplied. Do not execute or recommend live orders. Never guarantee profits."},
      {role:"user",content:message}
    ]});
    res.json({reply:out.choices?.[0]?.message?.content||"",mode:"demo-only"});
  }catch(e){res.status(503).json({error:e.message||"AI unavailable."})}
});

const MCP_TOOLS = [{name:"bonago_list_markets",description:"Search active public Deriv markets.",inputSchema:{type:"object",properties:{query:{type:"string"}},additionalProperties:false},annotations:{readOnlyHint:true}},{name:"bonago_scan_market",description:"Fetch public Deriv candles and return BUY SELL HOLD analysis. No trades.",inputSchema:{type:"object",properties:{symbol:{type:"string"},timeframe_minutes:{type:"integer",enum:[1,5,15,60]},count:{type:"integer",minimum:20,maximum:100}},required:["symbol"],additionalProperties:false},annotations:{readOnlyHint:true}},{name:"bonago_ask",description:"Ask BONAGO trading education and risk questions.",inputSchema:{type:"object",properties:{question:{type:"string",maxLength:3000}},required:["question"],additionalProperties:false},annotations:{readOnlyHint:true}}];
app.post("/mcp",express.json({limit:"64kb"}),async function(req,res){
const body=req.body;
if(!body||body.jsonrpc!=="2.0"||typeof body.method!=="string")return res.status(400).json({jsonrpc:"2.0",id:null,error:{code:-32600,message:"Invalid request"}});
const id=body.id;
function fail(code,message){return res.status(200).json({jsonrpc:"2.0",id:id,error:{code:code,message:message}});}
function success(result){return res.status(200).json({jsonrpc:"2.0",id:id,result:result});}
if(body.method.indexOf("notifications/")===0)return res.status(202).end();
if(body.method==="initialize")return success({protocolVersion:"2025-03-26",capabilities:{tools:{listChanged:false}},serverInfo:{name:"bonago-ai-trading",version:"1.1.0"},instructions:"BONAGO offers public market discovery, candle analysis and trading education. Demo-only. No private account data or trade execution."});
if(body.method==="ping")return success({});
if(body.method==="tools/list")return success({tools:MCP_TOOLS});
if(body.method!=="tools/call")return fail(-32601,"Method not found.");
const name=body.params&&body.params.name;
const args=body.params&&body.params.arguments||{};
if(!MCP_TOOLS.some(function(t){return t.name===name;}))return fail(-32602,"Unknown tool.");
if(!enforceAiRateLimit(req,res,10))return;
if(!BONAGO_CHATGPT_API_KEY)return res.status(503).json({jsonrpc:"2.0",id:id,error:{code:-32000,message:"Add BONAGO_CHATGPT_API_KEY to Render and redeploy."}});
let endpoint="";
let options={headers:{Authorization:"Bearer "+BONAGO_CHATGPT_API_KEY}};
if(name==="bonago_list_markets")endpoint="/api/chatgpt/v1/markets";
if(name==="bonago_scan_market"){const tf=Number(args.timeframe_minutes||5);const gran={1:60,5:300,15:900,60:3600}[tf];if(!args.symbol||!gran)return fail(-32602,"Provide symbol and timeframe_minutes 1, 5, 15 or 60.");const q=new URLSearchParams({symbol:String(args.symbol),granularity:String(gran),count:String(args.count||60)});endpoint="/api/chatgpt/v1/market-scan?"+q.toString();}
if(name==="bonago_ask"){const question=String(args.question||"").trim();if(!question||question.length>3000)return fail(-32602,"Question is required and must be under 3,000 characters.");endpoint="/api/chatgpt/v1/chat";options.method="POST";options.headers["Content-Type"]="application/json";options.body=JSON.stringify({message:question});}
try{const response=await fetch("http://127.0.0.1:"+PORT+endpoint,options);const data=await response.json();if(!response.ok)return success({content:[{type:"text",text:data.error||"Request failed"}],isError:true});if(name==="bonago_list_markets"&&args.query&&Array.isArray(data.symbols)){const term=String(args.query).toLowerCase();data.symbols=data.symbols.filter(function(item){return String(item.symbol||"").toLowerCase().includes(term)||String(item.display_name||"").toLowerCase().includes(term)||String(item.market||"").toLowerCase().includes(term);});}return success({content:[{type:"text",text:JSON.stringify(data,null,2)}],structuredContent:data});}catch(error){return fail(-32603,"BONAGO service request failed.");}
});
app.get("/mcp",function(req,res){res.status(405).set("Allow","POST").send("Use Streamable HTTP POST.");});
app.use(express.static(ROOT, {
  index: "index.html",
  extensions: ["html"],
  setHeaders(res, filePath) {
    if (path.basename(filePath) === "index.html") {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    }
  }
}));

app.get("*", (_req, res) => res.sendFile(path.join(ROOT, "index.html")));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`BONAGO web service listening on 0.0.0.0:${PORT}`);
});
