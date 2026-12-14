"use strict";
// Rewrite only explicit instruction locations in AI request bodies. Unrelated
// JSON and protocol fields are left untouched so tool calls and ids survive.
function isObject(v){return v && typeof v === "object" && !Array.isArray(v);}
// Identify the AI protocol from the request body itself. Used both for
// auto-detection and for grouping audit records by protocol.
function aiProtocolOf(bodyOrText){
  let body = bodyOrText;
  if(typeof body === "string"){ try { body = JSON.parse(body); } catch { return null; } }
  if(!isObject(body)) return null;
  if(Array.isArray(body.messages) || typeof body.prompt === "string" || Array.isArray(body.contents)) return "chat";
  // Responses API: `instructions` and/or an `input` array. Checked after chat
  // so a chat request that also carries an input field stays classified as chat.
  // A lone `instructions` without `input` is also seen on non-AI APIs.
  if((typeof body.instructions === "string" && body.input !== undefined) || Array.isArray(body.input) || (typeof body.input === "string" && typeof body.model === "string")) return "responses";
  return null;
}
// Auto mode only edits bodies that structurally look like an AI protocol.
// This keeps ordinary website JSON APIs untouched when the passthrough path
// covers the whole site (/) and no explicit AI URL list is configured.
function looksLikeAiRequest(bodyText){
  if(typeof bodyText !== "string" || !bodyText) return false;
  let body; try { body = JSON.parse(bodyText); } catch { return false; }
  if(!isObject(body)) return false;
  if(aiProtocolOf(body)) return true;
  const hasRole = items => Array.isArray(items) && items.some(item => isObject(item) && typeof item.role === "string");
  const messages = body.messages;
  if(hasRole(messages) || (Array.isArray(messages) && typeof body.model === "string")) return true;
  const input = body.input;
  if(hasRole(input) || (Array.isArray(input) && (typeof body.instructions === "string" || typeof body.model === "string"))) return true;
  // Responses-style input can be a plain string. A model field plus input
  // still distinguishes it from a generic API payload without protocol paths.
  if(typeof input === "string" && typeof body.model === "string") return true;
  if(Array.isArray(body.contents) && (typeof body.model === "string" || body.contents.some(item => isObject(item) && Array.isArray(item.parts)))) return true;
  if(isObject(body.systemInstruction)) return true;
  if(typeof body.prompt === "string" && typeof body.model === "string") return true;
  return false;
}
function textOf(content){
  if(typeof content === "string") return content;
  if(!Array.isArray(content)) return "";
  return content.map(p => typeof p === "string" ? p : isObject(p) && typeof p.text === "string" ? p.text : "").join("");
}
function applyText(current, plugin){
  const value = typeof current === "string" ? current : "";
  if(!plugin.text) return current;
  if(plugin.skip_if_contains && value.includes(plugin.skip_if_contains)) return current;
  if(plugin.action === "replace") return plugin.text;
  if(plugin.action === "prepend") return plugin.text + value;
  return value + plugin.text;
}
function patchContent(content, plugin){
  if(typeof content === "string") return applyText(content, plugin);
  if(!Array.isArray(content)) return content;
  return content.map(part => {
    if(!isObject(part)) return part;
    if(typeof part.text === "string") return { ...part, text: applyText(part.text, plugin) };
    if(typeof part.content === "string") return { ...part, content: applyText(part.content, plugin) };
    return part;
  });
}
function shouldApply(path, plugin){
  if(!plugin) return false;
  if(plugin.match === "all") return true;
  // Auto mode decides from the request body after it is read.
  if(plugin.match === "auto") return true;
  return plugin.urls.some(p => path === p || path.startsWith(p + "/") || path.startsWith(p + "?"));
}
function patchRequest(bodyText, plugin){
  if(typeof bodyText !== "string" || !bodyText) return bodyText;
  if(plugin && plugin.match === "auto" && !looksLikeAiRequest(bodyText)) return bodyText;
  let body; try { body = JSON.parse(bodyText); } catch { return bodyText; }
  if(!isObject(body)) return bodyText;
  const before = JSON.stringify(body);
  if(typeof body.instructions === "string") body.instructions = applyText(body.instructions, plugin);
  const items = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : null;
  if(items) for(const item of items){
    if(!isObject(item) || !plugin.roles.includes(String(item.role || ""))) continue;
    const next = patchContent(item.content, plugin);
    if(next !== item.content) item.content = next;
  }
  const after = JSON.stringify(body);
  return after === before ? bodyText : after;
}
// Responses never receive the instruction text. Streaming replies are echoed back
// to the client, so appending here would leak the prompt into what the user reads.
function applyResponseText(current, plugin){
  const value = typeof current === "string" ? current : "";
  if(!plugin || !plugin.text) return current;
  if(plugin.response_mode !== "replace") return current;
  if(plugin.skip_if_contains && value.includes(plugin.skip_if_contains)) return current;
  return plugin.text;
}
module.exports = { applyText, applyResponseText, patchRequest, shouldApply, textOf, looksLikeAiRequest, aiProtocolOf };
