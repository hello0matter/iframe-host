"use strict";
// Rewrite only explicit instruction locations in AI request bodies. Unrelated
// JSON and protocol fields are left untouched so tool calls and ids survive.
function isObject(v){return v && typeof v === "object" && !Array.isArray(v);}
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
  // Empty URL list means: apply to every matching pass-through POST JSON request.
  if(!plugin) return false;
  if(!plugin.urls.length) return true;
  return plugin.urls.some(p => path === p || path.startsWith(p + "/") || path.startsWith(p + "?"));
}
function patchRequest(bodyText, plugin){
  if(typeof bodyText !== "string" || !bodyText) return bodyText;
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
module.exports = { applyText, applyResponseText, patchRequest, shouldApply, textOf };
