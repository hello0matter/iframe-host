"use strict";
// Rewrite complete SSE events incrementally. Partial events stay buffered until
// their blank-line terminator arrives so ordering and framing are preserved.
function createSseRewriter(patchEvent){
  let buffer = "";
  function eventEnd(text){
    const a = text.indexOf("\n\n");
    const b = text.indexOf("\r\n\r\n");
    if(a < 0 && b < 0) return null;
    if(a < 0) return { index: b, length: 4 };
    if(b < 0) return { index: a, length: 2 };
    return a < b ? { index: a, length: 2 } : { index: b, length: 4 };
  }
  return {
    push(chunk){
      buffer += chunk;
      let output = "";
      for(;;){
        const end = eventEnd(buffer);
        if(!end) break;
        const stop = end.index + end.length;
        output += rewriteEvent(buffer.slice(0, stop), patchEvent);
        buffer = buffer.slice(stop);
      }
      return output;
    },
    flush(){
      const rest = buffer;
      buffer = "";
      return rest ? rewriteEvent(rest, patchEvent) : "";
    }
  };
}
function rewriteEvent(event, patchEvent){
  let body = event, suffix = "";
  if(body.endsWith("\r\n\r\n")) { suffix = "\r\n\r\n"; body = body.slice(0, -4); }
  else if(body.endsWith("\n\n")) { suffix = "\n\n"; body = body.slice(0, -2); }
  const lines = body.split(/\r?\n/);
  for(let i=0;i<lines.length;i++){
    if(!lines[i].startsWith("data:")) continue;
    const next = patchEvent(lines[i]);
    if(next !== lines[i]) lines[i] = next;
  }
  return lines.join("\n") + suffix;
}
module.exports = { createSseRewriter, rewriteEvent };
