import {AppError} from './store.mjs';

export function externalApiEndpoint(value) {
  const invalid = () => new AppError(400, '请填写 HTTPS API 根地址，例如 https://service.example/v1','invalid_external_api_url');
  if (typeof value !== 'string' || value.length > 2048) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[\\\s]/.test(value)) throw invalid();
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/(?:responses|models|chat\/completions)$/i.test(path)) throw invalid();
  return url.origin + (path || '/v1');
}
