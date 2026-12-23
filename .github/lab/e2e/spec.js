const fs = require('fs'), vm = require('vm'); const [iso, virtio, out] = process.argv.slice(2);
const src = ['data', 'model', 'templates', 'gen', 'local'].map(n => fs.readFileSync(`js/${n}.js`, 'utf8')).join('\n');
const f = `;(()=>{const w=newWorkspace();Object.assign(w.tpl.v,{winIsoPath:${JSON.stringify(iso)},virtioPath:${JSON.stringify(virtio)},edition:'Windows 11 Enterprise LTSC 2024 Evaluation',productKey:' ',uiLang:'en-US',tplNet:'nat',memory:6144});
w.vpn.outbounds.push({id:'1',v:parseVless('vless://5783a3e7-e373-51cd-8642-c83782b807c5@192.0.2.10:443?type=ws&security=tls&sni=example.com&path=%2F#lab')});
const p=newProfile(w,'dell-optiplex-7090');w.profiles.push(p);p.v.memory=4096;p.v.cores=2;p.v.threads=1;
return JSON.stringify({tpl:localTplSpec(w),vm:localVmSpec(w,p),gw:localGwFiles(w,{davPort:47731})})})()`;
fs.writeFileSync(out, vm.runInNewContext(src.replace(/'use strict';/g, '') + f, { crypto: globalThis.crypto, btoa, URLSearchParams, URL, console, TextEncoder, structuredClone, unescape, encodeURIComponent, decodeURIComponent }));
