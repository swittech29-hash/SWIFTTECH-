require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const { nanoid } = require("nanoid");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
const app = express();
const PORT = Number(process.env.PORT || 3000);
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const DATA_DIR = path.join(__dirname, "data");
const DEPLOY_ROOT = path.resolve(process.env.DEPLOY_ROOT || path.join(__dirname, "deployments"));
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(DEPLOY_ROOT, { recursive: true });

const required = ["JWT_SECRET", "ENCRYPTION_KEY"];
for (const key of required) if (!process.env[key]) {
  console.error(`Missing required environment variable: ${key}`);
  process.exit(1);
}
if (!/^[a-f0-9]{64}$/i.test(process.env.ENCRYPTION_KEY)) {
  console.error("ENCRYPTION_KEY must be exactly 64 hexadecimal characters.");
  process.exit(1);
}

const db = new Database(path.join(DATA_DIR, "swifttech.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
 github_id TEXT, github_login TEXT, github_token TEXT, is_admin INTEGER DEFAULT 0,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS deployments (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, repo_url TEXT NOT NULL,
 container_id TEXT, port INTEGER NOT NULL, status TEXT DEFAULT 'created',
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(user_id) REFERENCES users(id)
);
`);
const q = {
  userByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
  userById: db.prepare("SELECT * FROM users WHERE id = ?"),
  insertUser: db.prepare("INSERT INTO users (id,email,password_hash,is_admin) VALUES (?,?,?,?)"),
  updateGithub: db.prepare("UPDATE users SET github_id=?,github_login=?,github_token=? WHERE id=?"),
  insertDeployment: db.prepare("INSERT INTO deployments (id,user_id,name,repo_url,port,status) VALUES (?,?,?,?,?,'building')"),
  deployments: db.prepare("SELECT * FROM deployments WHERE user_id=? ORDER BY created_at DESC"),
  deployment: db.prepare("SELECT * FROM deployments WHERE id=? AND user_id=?"),
  updateDeployment: db.prepare("UPDATE deployments SET container_id=?,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?"),
  updateStatus: db.prepare("UPDATE deployments SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?"),
  deleteDeployment: db.prepare("DELETE FROM deployments WHERE id=? AND user_id=?"),
  countDeployments: db.prepare("SELECT COUNT(*) AS n FROM deployments WHERE user_id=?")
};

function encrypt(value) {
  if (!value) return null;
  const key = Buffer.from(process.env.ENCRYPTION_KEY, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
function decrypt(value) {
  if (!value) return null;
  const data = Buffer.from(value, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(process.env.ENCRYPTION_KEY, "hex"), data.subarray(0,12));
  decipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}
function tokenFor(user) {
  return jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "7d", issuer: "swifttech" });
}
function safeUser(user) {
  return { id: user.id, email: user.email, githubLogin: user.github_login, githubConnected: !!user.github_token, isAdmin: !!user.is_admin };
}
function auth(req,res,next) {
  try {
    const token = req.cookies.swifttech || (req.headers.authorization || "").replace(/^Bearer\s+/i,"");
    if (!token) return res.status(401).json({ error: "Please sign in." });
    const payload = jwt.verify(token, process.env.JWT_SECRET, { issuer: "swifttech" });
    const user = q.userById.get(payload.sub);
    if (!user) return res.status(401).json({ error: "Account not found." });
    req.user = user; next();
  } catch { return res.status(401).json({ error: "Session expired. Please sign in again." }); }
}
function admin(req,res,next) {
  if (!req.user.is_admin) return res.status(403).json({ error: "Admin access required." });
  next();
}
function run(command, args, options={}) {
  return execFileAsync(command, args, { timeout: 1000 * 60 * 15, maxBuffer: 4 * 1024 * 1024, ...options });
}
function validRepo(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "github.com" &&
      /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(u.pathname) &&
      !u.username && !u.password;
  } catch { return false; }
}
function repoParts(url) {
  const parts = new URL(url).pathname.split("/").filter(Boolean);
  return { owner: parts[0], repo: parts[1].replace(/\.git$/,"") };
}
function cleanName(s) {
  return String(s || "bot").toLowerCase().replace(/[^a-z0-9-]/g,"-").replace(/-+/g,"-").replace(/^-|-$/g,"").slice(0,35) || "bot";
}
async function allocatePort() {
  // Docker will fail safely if a port is already occupied; retry a bounded range.
  const used = new Set(db.prepare("SELECT port FROM deployments").all().map(x => x.port));
  for (let p=3100; p<6100; p++) if (!used.has(p)) return p;
  throw new Error("No deployment ports available.");
}
async function getGithubToken(user) {
  return user.github_token ? decrypt(user.github_token) : null;
}
async function githubRepoExists(owner, repo, token) {
  const headers = { "Accept":"application/vnd.github+json", "User-Agent":"SWIFTTECH-Host" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers });
  if (!response.ok) throw new Error(response.status === 404 ? "Repository not found or not accessible. Connect GitHub for private repositories." : `GitHub API error (${response.status}).`);
  return response.json();
}
async function deployRepo(user, deployment) {
  const folder = path.join(DEPLOY_ROOT, deployment.id);
  fs.mkdirSync(folder, { recursive: true });
  const { owner, repo } = repoParts(deployment.repo_url);
  const token = await getGithubToken(user);
  const info = await githubRepoExists(owner, repo, token);
  let cloneUrl = `https://github.com/${owner}/${repo}.git`;
  if (token) cloneUrl = `https://x-access-token:${encodeURIComponent(token)}@github.com/${owner}/${repo}.git`;
  try {
    await run("git", ["clone", "--depth", "1", cloneUrl, folder]);
  } catch (e) {
    throw new Error("Could not clone repository. Check that it is accessible and contains a valid Git repository.");
  } finally {
    // Remove token from any persisted remote URL after clone.
    try { await run("git", ["-C", folder, "remote", "set-url", "origin", `https://github.com/${owner}/${repo}.git`]); } catch {}
  }
  const pkgPath = path.join(folder, "package.json");
  if (!fs.existsSync(path.join(folder, "Dockerfile"))) {
    if (!fs.existsSync(pkgPath)) throw new Error("Repository needs a Dockerfile or a Node.js package.json.");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (!pkg.scripts || !pkg.scripts.start) throw new Error("package.json must define a start script.");
    fs.writeFileSync(path.join(folder, "Dockerfile"), `FROM node:20-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV NODE_ENV=production
CMD ["npm","start"]
`);
  }
  const image = `swifttech-${deployment.id}`;
  await run("docker", ["build", "--pull", "-t", image, folder]);
  const containerName = `swifttech-${deployment.id}`;
  const { stdout } = await run("docker", [
    "run","-d","--name",containerName,"--restart","unless-stopped",
    "--label",`swifttech.user=${user.id}`,"--label",`swifttech.deployment=${deployment.id}`,
    "--memory",process.env.DEPLOY_MEMORY || "512m",
    "--cpus",process.env.DEPLOY_CPUS || "1",
    "--pids-limit",process.env.DEPLOY_PIDS_LIMIT || "128",
    "--security-opt","no-new-privileges",
    "--cap-drop","ALL",
    "--read-only",
    "--tmpfs","/tmp:rw,noexec,nosuid,size=64m",
    "-p",`${deployment.port}:3000`,
    image
  ]);
  const containerId = stdout.trim();
  q.updateDeployment.run(containerId, "running", deployment.id);
  return containerId;
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.use("/api", rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, "public")));

app.post("/api/register", async (req,res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:"Enter a valid email."});
    if (password.length < 10) return res.status(400).json({error:"Password must be at least 10 characters."});
    if (q.userByEmail.get(email)) return res.status(409).json({error:"Email already registered."});
    const id = nanoid(16);
    const isAdmin = email === String(process.env.ADMIN_EMAIL || "").toLowerCase() ? 1 : 0;
    q.insertUser.run(id,email,await bcrypt.hash(password,12),isAdmin);
    const user = q.userById.get(id);
    res.cookie("swifttech",tokenFor(user),{httpOnly:true,sameSite:"lax",secure:APP_URL.startsWith("https://"),maxAge:7*86400000});
    res.json({user:safeUser(user)});
  } catch { res.status(500).json({error:"Could not create account."}); }
});
app.post("/api/login", async (req,res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const user = q.userByEmail.get(email);
  if (!user || !(await bcrypt.compare(String(req.body.password || ""),user.password_hash))) return res.status(401).json({error:"Email or password is incorrect."});
  res.cookie("swifttech",tokenFor(user),{httpOnly:true,sameSite:"lax",secure:APP_URL.startsWith("https://"),maxAge:7*86400000});
  res.json({user:safeUser(user)});
});
app.post("/api/logout",(req,res)=>{res.clearCookie("swifttech");res.json({ok:true});});
app.get("/api/me",auth,(req,res)=>res.json({user:safeUser(req.user)}));

app.get("/auth/github",auth,(req,res)=>{
  if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) return res.status(503).send("GitHub OAuth is not configured.");
  const state = nanoid(24);
  res.cookie("gh_state",state,{httpOnly:true,sameSite:"lax",secure:APP_URL.startsWith("https://"),maxAge:10*60*1000});
  res.cookie("gh_user",req.user.id,{httpOnly:true,sameSite:"lax",secure:APP_URL.startsWith("https://"),maxAge:10*60*1000});
  const params = new URLSearchParams({client_id:process.env.GITHUB_CLIENT_ID,redirect_uri:`${APP_URL}/auth/github/callback`,scope:"repo read:user",state});
  res.redirect(`https://github.com/login/oauth/authorize?${params}`);
});
app.get("/auth/github/callback",async(req,res)=>{
  try {
    if (!req.cookies.gh_state || req.cookies.gh_state !== req.query.state || !req.cookies.gh_user) throw new Error("OAuth state validation failed.");
    const tokenResp = await fetch("https://github.com/login/oauth/access_token",{method:"POST",headers:{"Accept":"application/json","Content-Type":"application/json"},body:JSON.stringify({client_id:process.env.GITHUB_CLIENT_ID,client_secret:process.env.GITHUB_CLIENT_SECRET,code:req.query.code})});
    const tokenData = await tokenResp.json();
    if (!tokenData.access_token) throw new Error("GitHub authorization failed.");
    const gh = await fetch("https://api.github.com/user",{headers:{Authorization:`Bearer ${tokenData.access_token}`,Accept:"application/vnd.github+json","User-Agent":"SWIFTTECH-Host"}});
    if (!gh.ok) throw new Error("Could not read GitHub profile.");
    const profile = await gh.json();
    q.updateGithub.run(String(profile.id),profile.login,encrypt(tokenData.access_token),req.cookies.gh_user);
    res.clearCookie("gh_state");res.clearCookie("gh_user");res.redirect("/?github=connected");
  } catch(e) { res.status(400).send(`GitHub connection failed: ${String(e.message).replace(/[<>&]/g,"")}`); }
});

app.get("/api/deployments",auth,(req,res)=>res.json({deployments:q.deployments.all(req.user.id).map(d=>({...d,publicUrl:`${process.env.PUBLIC_HOST || "localhost"}:${d.port}`}))}));
app.post("/api/deployments",auth,async(req,res)=>{
  let id;
  try {
    const repoUrl = String(req.body.repoUrl || "").trim();
    if (!validRepo(repoUrl)) return res.status(400).json({error:"Enter a valid HTTPS GitHub repository URL (github.com/owner/repo)."});
    const max = Number(process.env.MAX_DEPLOYMENTS_PER_USER || 3);
    if (q.countDeployments.get(req.user.id).n >= max) return res.status(403).json({error:`Your account limit is ${max} deployments.`});
    const {owner,repo} = repoParts(repoUrl);
    const info = await githubRepoExists(owner,repo,await getGithubToken(req.user));
    const port = await allocatePort();
    id = nanoid(12);
    const name = cleanName(req.body.name || info.name);
    q.insertDeployment.run(id,req.user.id,name,`https://github.com/${owner}/${repo}`,port);
    const deployment = q.deployment.get(id,req.user.id);
    res.status(202).json({message:"Deployment build started.",deployment});
    deployRepo(req.user,deployment).catch(async e=>{
      q.updateStatus.run("failed",id);
      try { await run("docker",["rm","-f",`swifttech-${id}`]); } catch {}
      console.error(`Deployment ${id} failed:`,e.message);
    });
  } catch(e) {
    if (id) q.updateStatus.run("failed",id);
    res.status(400).json({error:e.message || "Deployment failed."});
  }
});
app.get("/api/deployments/:id/logs",auth,async(req,res)=>{
  const d=q.deployment.get(req.params.id,req.user.id);
  if(!d) return res.status(404).json({error:"Deployment not found."});
  try { const {stdout,stderr}=await run("docker",["logs","--tail","200",`swifttech-${d.id}`]);res.type("text/plain").send((stdout||"")+(stderr||"")||"No logs yet."); }
  catch { res.type("text/plain").send("Container has no logs or is not running."); }
});
app.post("/api/deployments/:id/:action",auth,async(req,res)=>{
  const d=q.deployment.get(req.params.id,req.user.id);
  if(!d) return res.status(404).json({error:"Deployment not found."});
  const action=req.params.action;
  if(!["start","stop","restart"].includes(action)) return res.status(400).json({error:"Unsupported action."});
  try {
    await run("docker",[action,`swifttech-${d.id}`]);
    q.updateStatus.run(action==="stop"?"stopped":"running",d.id);
    res.json({ok:true,status:action==="stop"?"stopped":"running"});
  } catch { res.status(400).json({error:"Docker could not perform that action."}); }
});
app.delete("/api/deployments/:id",auth,async(req,res)=>{
  const d=q.deployment.get(req.params.id,req.user.id);
  if(!d) return res.status(404).json({error:"Deployment not found."});
  try { await run("docker",["rm","-f",`swifttech-${d.id}`]); } catch {}
  try { await run("docker",["image","rm",`swifttech-${d.id}`]); } catch {}
  fs.rmSync(path.join(DEPLOY_ROOT,d.id),{recursive:true,force:true});
  q.deleteDeployment.run(d.id,req.user.id);
  res.json({ok:true});
});
app.get("/api/admin/stats",auth,admin,(req,res)=>{
  res.json({users:db.prepare("SELECT COUNT(*) n FROM users").get().n,deployments:db.prepare("SELECT COUNT(*) n FROM deployments").get().n,running:db.prepare("SELECT COUNT(*) n FROM deployments WHERE status='running'").get().n});
});
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,"0.0.0.0",()=>console.log(`SWIFTTECH panel listening on ${PORT}`));
