const $ = id => document.getElementById(id);
let registerMode = false, currentUser = null;
function toast(message){const el=$("toast");el.textContent=message;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),3200)}
async function api(url, options={}) {
  const response=await fetch(url,{credentials:"same-origin",headers:{"Content-Type":"application/json",...(options.headers||{})},...options});
  const type=response.headers.get("content-type")||"";
  const data=type.includes("application/json")?await response.json():await response.text();
  if(!response.ok) throw new Error(data.error||data||"Request failed");
  return data;
}
function showAuth(){ $("authView").classList.remove("hidden");$("appView").classList.add("hidden"); }
function showApp(){ $("authView").classList.add("hidden");$("appView").classList.remove("hidden");$("avatar").textContent=(currentUser.email||"S")[0].toUpperCase(); }
function setMode(){ $("authTitle").textContent=registerMode?"Create your workspace.":"Deploy without limits."; $("authSubtitle").textContent=registerMode?"One account. All your bot deployments.":"Your bots. Your code. Your control."; $("authSubmit").innerHTML=registerMode?"Create account <span>→</span>":"Sign in <span>→</span>"; $("switchText").textContent=registerMode?"Already have an account?":"New to SWIFTTECH?";$("switchAuth").textContent=registerMode?"Sign in":"Create account";$("password").autocomplete=registerMode?"new-password":"current-password";}
$("switchAuth").onclick=()=>{registerMode=!registerMode;setMode()};
$("authForm").onsubmit=async e=>{e.preventDefault();try{const data=await api(registerMode?"/api/register":"/api/login",{method:"POST",body:JSON.stringify({email:$("email").value,password:$("password").value})});currentUser=data.user;showApp();await loadDeployments();toast("Welcome to SWIFTTECH.");}catch(err){toast(err.message)}};
$("logout").onclick=async()=>{await api("/api/logout",{method:"POST"});currentUser=null;showAuth()};
async function loadDeployments(){
  try{
    const {deployments}=await api("/api/deployments");
    $("totalCount").textContent=deployments.length;
    $("runningCount").textContent=deployments.filter(d=>d.status==="running").length;
    $("stoppedCount").textContent=deployments.filter(d=>d.status!=="running").length;
    if(!deployments.length){$("deploymentList").innerHTML=`<div class="empty"><div class="empty-icon">⌘</div><h3>No deployments yet</h3><p>Connect a GitHub repository to launch your first bot.</p><button class="primary" id="emptyDeploy">Deploy your first bot →</button></div>`;$("emptyDeploy").onclick=openDeploy;return;}
    $("deploymentList").innerHTML=deployments.map(d=>`<article class="deployment"><div><div class="dep-name">${esc(d.name)}</div><div class="dep-repo">${esc(d.repo_url)}</div><div class="dep-url">${esc(d.publicUrl)}</div><div class="dep-actions"><button class="mini" data-action="logs" data-id="${d.id}">Logs</button><button class="mini" data-action="${d.status==="running"?"stop":"start"}" data-id="${d.id}">${d.status==="running"?"Stop":"Start"}</button><button class="mini" data-action="restart" data-id="${d.id}">Restart</button><button class="mini danger" data-action="delete" data-id="${d.id}">Delete</button></div></div><span class="dep-status ${d.status}">${esc(d.status)}</span></article>`).join("");
    $("deploymentList").querySelectorAll("button[data-action]").forEach(b=>b.onclick=()=>deploymentAction(b.dataset.id,b.dataset.action));
  }catch(e){if(e.message.includes("sign in"))showAuth();else toast(e.message)}
}
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function openDeploy(){$("deployModal").classList.remove("hidden")}
$("newDeploy").onclick=openDeploy;
$("closeModal").onclick=()=>$("deployModal").classList.add("hidden");
$("deployForm").onsubmit=async e=>{e.preventDefault();$("deploySubmit").disabled=true;$("deploySubmit").textContent="Starting deployment…";try{const data=await api("/api/deployments",{method:"POST",body:JSON.stringify({name:$("appName").value,repoUrl:$("repoUrl").value})});toast(data.message);$("deployModal").classList.add("hidden");$("deployForm").reset();await loadDeployments();setTimeout(loadDeployments,7000);}catch(err){toast(err.message)}finally{$("deploySubmit").disabled=false;$("deploySubmit").innerHTML='Start deployment <span>→</span>'}};
async function deploymentAction(id,action){
  try{
    if(action==="delete"&&!confirm("Permanently delete this deployment and its container?"))return;
    if(action==="logs"){const text=await api(`/api/deployments/${id}/logs`);$("logsOutput").textContent=text;$("logsTitle").textContent="Deployment logs";$("logsModal").classList.remove("hidden");return}
    if(action==="delete")await api(`/api/deployments/${id}`,{method:"DELETE"});
    else await api(`/api/deployments/${id}/${action}`,{method:"POST"});
    toast(action==="delete"?"Deployment deleted.":`Deployment ${action} requested.`);await loadDeployments();
  }catch(e){toast(e.message)}
}
$("closeLogs").onclick=()=>$("logsModal").classList.add("hidden");
$("refresh").onclick=loadDeployments;
$("navDeploy").onclick=()=>$("deployPanel").scrollIntoView({behavior:"smooth"});
$("navGithub").onclick=()=>{if(confirm("Connect your GitHub account? You will be redirected to GitHub to authorize SWIFTTECH."))location.href="/auth/github"};
(async()=>{try{const data=await api("/api/me");currentUser=data.user;showApp();await loadDeployments();if(new URLSearchParams(location.search).get("github")==="connected")toast("GitHub account connected.");}catch{showAuth()}})();
