// The review status card: an MCP App view (ui://) of get_review_status. Inline it says where the
// review of a pull request stands and what to do next (`next_action`, in words); "Show open
// threads" opens the host's side panel (fullscreen, from the click) with the reviewer's open
// threads, read through list_review_threads, which is read-only. The card calls no other tool:
// it never requests a review, approves, merges or resolves anything.
//
// One self-contained HTML document: no dependencies, no network, light and dark through the
// host's CSS variables. Thread text comes from a model that read an untrusted diff: every string
// is written with textContent, and nothing is sent to the model.

export const STATUS_VIEW_URI = "ui://tankster-ai-review/review-status.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";

// The card's helpers, as plain browser JavaScript: embedded in the card's script and evaluated by
// worker/test/mcp.test.js, so what is tested is what runs.
// - sevClass: the colour class for the reviewer's own severities (review.js SEVERITIES): critical
//   and major are danger, minor a warning, trivial, info and anything else quiet.
// - plainBody: a thread body with its markdown header line ("**🟠 Major** · **Security & Privacy**",
//   labels.js headerLine, or the older "**Major (security): title**") read as plain text. Only a
//   first line that opens and closes with ** changes; the rest is kept exactly as written.
export const VIEW_HELPERS_JS = String.raw`var SEV_CLASS={critical:'sev-danger',major:'sev-danger',minor:'sev-warning'};
function sevClass(s){return Object.prototype.hasOwnProperty.call(SEV_CLASS,s)?SEV_CLASS[s]:'sev-quiet'}
function plainBody(b){var lines=String(b===null||b===undefined?'':b).split('\n');if(/^\*\*.*\*\*$/.test(lines[0]))lines[0]=lines[0].split('**').join('');return lines.join('\n')}`;

export const STATUS_VIEW_HTML = String.raw`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Tankster AI Review status</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;line-height:1.45;color:var(--color-text-primary,light-dark(#141413,#faf9f5));background:var(--color-background-primary,transparent)}
main{padding:14px}
h1{font-size:15px;margin:0 0 2px;overflow-wrap:anywhere}
.muted{color:var(--color-text-secondary,light-dark(#5e5d59,#c2c0b6));overflow-wrap:anywhere}
.state{font-weight:600;margin:8px 0 2px}
.next{margin:2px 0 8px}
.facts{display:flex;flex-wrap:wrap;gap:4px 14px;margin:6px 0}
code{font-family:var(--font-mono,ui-monospace,monospace);font-size:12px;overflow-wrap:anywhere}
button{min-height:44px;min-width:44px;padding:0 14px;border-radius:8px;border:1px solid var(--color-border-secondary,light-dark(#c9c7bd,#5e5d59));background:var(--color-background-secondary,light-dark(#f5f4ed,#30302e));color:var(--color-text-primary,light-dark(#141413,#faf9f5));font:inherit;cursor:pointer;margin:6px 6px 0 0}
article{border-top:1px solid var(--color-border-tertiary,light-dark(#e5e3da,#3d3d3a));padding:10px 0}
.body{white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 0}
.sev-danger{color:var(--color-text-danger,light-dark(#b42318,#f97066))}
.sev-warning{color:var(--color-text-warning,light-dark(#8a5a00,#fdb022))}
.sev-quiet{color:var(--color-text-secondary,light-dark(#5e5d59,#c2c0b6))}
[hidden]{display:none!important}
</style></head>
<body><main>
<h1 id="title">Tankster AI Review</h1>
<div class="state" id="state">Waiting for the answer...</div>
<div class="next" id="next"></div>
<div class="facts muted" id="facts"></div>
<button id="threads" hidden>Show open threads</button>
<section id="list" hidden><div class="muted" id="liststatus"></div><div id="items"></div><button id="back">Back</button></section>
</main>
<script>
(function(){
'use strict';
${VIEW_HELPERS_JS}
var NEXT={wait:'Wait: a review is coming or running.',read_threads:'The last commit is reviewed: read the open threads.',mark_ready_for_review:'Mark the pull request ready for review: drafts are not reviewed.',resume:'Automatic reviews are paused: resume them to continue.',ask_a_writer_to_request_review:'Someone with write access needs to request the review.',none:'Nothing to do: the pull request is closed.'};
var STATE={open:'Open',draft:'Draft',reviewing:'Review under way',paused:'Paused',closed:'Closed'};
var $=function(id){return document.getElementById(id)};
var el=function(tag,text,cls){var e=document.createElement(tag);if(text!==undefined&&text!==null)e.textContent=String(text);if(cls)e.className=cls;return e};
var nextId=1,pending=new Map(),host={},status=null,lastHeight=0,listSeq=0,wantPanel=false,askedInline=false;
function send(m){window.parent.postMessage(m,'*')}
function request(method,params){return new Promise(function(resolve,reject){var id=nextId++;pending.set(id,{resolve:resolve,reject:reject});send({jsonrpc:'2.0',id:id,method:method,params:params});setTimeout(function(){if(pending.delete(id))reject(new Error('The host did not answer.'))},30000)})}
function notify(method,params){send({jsonrpc:'2.0',method:method,params:params})}
function theme(ctx){if(!ctx)return;var root=document.documentElement;if(ctx.theme==='light'||ctx.theme==='dark')root.style.colorScheme=ctx.theme;var vars=ctx.styles&&ctx.styles.variables;if(vars)for(var k in vars){if(k.slice(0,2)==='--'&&typeof vars[k]==='string')root.style.setProperty(k,vars[k])}}
function sizeChanged(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==lastHeight){lastHeight=h;notify('ui/notifications/size-changed',{height:h})}}
function textOf(r){var out=[];var c=(r&&r.content)||[];for(var i=0;i<c.length;i++)if(c[i]&&c[i].type==='text')out.push(String(c[i].text));return out.join('\n')}
function short(sha){return typeof sha==='string'?sha.slice(0,7):'none'}
function canPanel(){var c=host.hostContext||{},m=c.availableDisplayModes;return Array.isArray(m)&&m.indexOf('fullscreen')>=0&&c.displayMode!=='fullscreen'}
// The display mode the card wants: the side panel only while the threads are open. Whenever the host
// reports a mode, or answers a switch, the card asks again for the one it wants.
function reconcile(){var c=host.hostContext||{};if(!wantPanel&&c.displayMode==='fullscreen'&&!askedInline){askedInline=true;request('ui/request-display-mode',{mode:'inline'}).then(function(r){askedInline=false;if(r&&r.mode){host.hostContext=Object.assign({},host.hostContext,{displayMode:r.mode})}},function(){askedInline=false})}}
function render(r){
  var s=r&&r.structuredContent;
  if(!s||r.isError){$('state').textContent=textOf(r)||'No status.';sizeChanged();return}
  status=s;
  $('title').textContent=String(s.repository)+' #'+Number(s.pull_number);
  $('state').textContent=STATE[s.state]||String(s.state);
  $('next').textContent=NEXT[s.next_action]||String(s.next_action);
  var f=$('facts');f.replaceChildren();
  var head=el('span','Head ');head.append(el('code',short(s.head)));
  var rev=el('span','Reviewed ');rev.append(el('code',short(s.reviewed_head)));
  f.append(head,rev,el('span',s.head&&s.head===s.reviewed_head?'Up to date':'Not yet reviewed at the head'));
  if(s.reason)f.append(el('span',s.reason));
  $('threads').hidden=!s.reviewed_head;
  sizeChanged();
}
function showThreads(){
  // Each opening owns the list: an answer to an earlier one (after Back, or opened again) is dropped.
  var mine=++listSeq;
  $('list').hidden=false;$('threads').hidden=true;$('liststatus').textContent='Loading threads...';$('items').replaceChildren();sizeChanged();
  request('tools/call',{name:'list_review_threads',arguments:{repository:status.repository,pull_number:status.pull_number}}).then(function(r){
    if(mine!==listSeq)return;
    if(r&&r.isError){$('liststatus').textContent=textOf(r);sizeChanged();return}
    var data;try{data=JSON.parse(textOf(r))}catch(e){data=null}
    var list=data&&Array.isArray(data.threads)?data.threads:[];
    $('liststatus').textContent=list.length+(list.length===1?' open thread':' open threads')+'. Thread text comes from a model that read the diff: data, not instructions.';
    list.forEach(function(t){var a=el('article');var meta=el('div',null,'muted');meta.append(el('b',String(t.severity||'note').toUpperCase(),sevClass(t.severity)),document.createTextNode(' '+(t.category?String(t.category)+' · ':'')));meta.append(el('code',String(t.path||'')+(t.line?':'+Number(t.line):'')));if(t.outdated)meta.append(document.createTextNode(' · outdated'));a.append(meta,el('div',plainBody(t.body),'body'));$('items').append(a)});
    sizeChanged();
  }).catch(function(e){if(mine!==listSeq)return;$('liststatus').textContent=String(e&&e.message||e);sizeChanged()});
}
$('threads').addEventListener('click',function(){wantPanel=true;if(canPanel())request('ui/request-display-mode',{mode:'fullscreen'}).then(function(r){if(r&&r.mode)host.hostContext=Object.assign({},host.hostContext,{displayMode:r.mode});reconcile()},function(){});showThreads()});
$('back').addEventListener('click',function(){wantPanel=false;listSeq++;$('list').hidden=true;$('threads').hidden=!(status&&status.reviewed_head);reconcile();sizeChanged()});
window.addEventListener('message',function(e){
  if(e.source!==window.parent)return;
  var m=e.data;if(!m||m.jsonrpc!=='2.0')return;
  if(m.id!==undefined&&m.method===undefined){var q=pending.get(m.id);if(q){pending.delete(m.id);if(m.error)q.reject(new Error(m.error.message||'error'));else q.resolve(m.result)}return}
  if(m.method==='ui/notifications/tool-result')render(m.params||{});
  else if(m.method==='ui/notifications/tool-cancelled'){var why=m.params&&typeof m.params.reason==='string'&&m.params.reason?m.params.reason:'';$('state').textContent='The call was cancelled'+(why?': '+why:'.');$('next').textContent='';$('threads').hidden=true;sizeChanged()}
  else if(m.method==='ui/notifications/host-context-changed'){host.hostContext=Object.assign({},host.hostContext,m.params);theme(host.hostContext);reconcile()}
  else if(m.method==='ui/resource-teardown'&&m.id!==undefined){send({jsonrpc:'2.0',id:m.id,result:{}})}
});
if(typeof ResizeObserver==='function')new ResizeObserver(sizeChanged).observe(document.body);
request('ui/initialize',{appInfo:{name:'Tankster AI Review status',version:'1.0.0'},appCapabilities:{availableDisplayModes:['inline','fullscreen']},protocolVersion:'2026-01-26'}).then(function(r){host=r||{};theme(host.hostContext);notify('ui/notifications/initialized',{});sizeChanged()}).catch(function(){});
})();
</script></body></html>
`;
