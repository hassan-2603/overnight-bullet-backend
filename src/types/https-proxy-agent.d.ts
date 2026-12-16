declare module 'https-proxy-agent' {
  import * as http from 'http';
  export class HttpsProxyAgent<Uri extends string = string> extends http.Agent {
    constructor(proxy: Uri | URL, opts?: Record<string, unknown>);
  }
}
