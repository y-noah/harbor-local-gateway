import {AppError} from './store.mjs';
import {requireDepartmentScope} from './department-access.mjs';

const route='/api/admin/codex-setup-script';
const maximumBytes=1048576;
const extensions=new Map([['windows','ps1'],['bat','bat'],['wsl','sh']]);

// The download carries no identity or tenant data. Employee authentication and
// device/model permissions are checked when the recipient runs the script.
export function createCodexSetupDownload({auth,endpoint,render}={}){
 if(typeof auth?.context!=='function'||typeof endpoint!=='function'||typeof render!=='function')throw new AppError(503,'接入脚本下载未配置完整','codex_setup_configuration');
 return {async handle(req,res,{signal}={}){
  const url=new URL(req.url,'http://localhost');if(url.pathname!==route)return false;
  const identity=await auth.context(req);
  if(!identity)throw new AppError(401,'请先登录管理后台','admin_required');
  requireDepartmentScope(identity,{allowGlobal:true,roles:['super_admin','department_admin']});
  if(req.method!=='GET')throw new AppError(405,'接入脚本仅支持下载','method_not_allowed');
  const platform=url.searchParams.get('platform')??'windows';
  if([...url.searchParams.keys()].some(key=>key!=='platform')||url.searchParams.getAll('platform').length>1||!extensions.has(platform))throw new AppError(400,'请选择 Windows 或 WSL 接入脚本','codex_setup_platform_invalid');
  // Never take an endpoint, credential or forwarded origin from the request.
  const baseUrl=endpoint(),base=new URL(baseUrl);
  if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.pathname!=='/v1'||base.search||base.hash)throw new AppError(503,'接入脚本地址配置无效','codex_setup_configuration');
  signal?.throwIfAborted();
  let text=await render({platform,baseUrl});
  if(typeof text!=='string'||!text.length||Buffer.byteLength(text)>maximumBytes)throw new AppError(503,'接入脚本文件无效','codex_setup_configuration');
  // Windows PowerShell 5.1 needs the BOM to decode Chinese UTF-8 correctly.
  if(platform==='windows'&&!text.startsWith('\uFEFF'))text='\uFEFF'+text;
  const content=Buffer.from(text),filename='harbor-codex-setup.'+extensions.get(platform);
  signal?.throwIfAborted();
  res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="'+filename+'"','Content-Length':content.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(content);return true;
 }};
}
