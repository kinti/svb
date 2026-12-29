// Optional development dependency: sharp. No network or browser required.
import {createRequire} from 'node:module';
import {readFileSync,readdirSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const src = process.argv[3] ? pathToFileURL(resolve(process.argv[3]) + '/') : new URL('../src/', import.meta.url);
const {encode} = await import(new URL('encoder.js', src));
const {decode} = await import(new URL('decoder.js', src));
const sharp = createRequire(import.meta.url)('sharp');
const render = svg => sharp(Buffer.from(svg),{density:288}).resize(96,96,{fit:'contain',background:'#0000'}).ensureAlpha().extractChannel('alpha').raw().toBuffer();
for (const dir of ['feather-icons/dist/icons','bootstrap-icons/icons','simple-icons/icons']) {
  const rows=[];
  let warnings=0, failed=0;
  for (const file of readdirSync('node_modules/'+dir).filter(f=>f.endsWith('.svg')).sort()) {
    try {
      const input=readFileSync('node_modules/'+dir+'/'+file,'utf8');
      const enc=encode(input,{scale:Number(process.argv[2] ?? 64)});
      if(enc.warnings.length) warnings++;
      const out=decode(enc.bytes);
      if(!out.meta.elements) throw Error('empty geometry');
      const [a,b]=await Promise.all([render(input),render(out.svg)]);
      let delta=0,union=0,ink=0;
      for(let i=0;i<a.length;i++){
        delta+=Math.abs(a[i]-b[i]); union+=Math.max(a[i],b[i]); ink+=b[i];
      }
      if(!ink) throw Error('blank render');
      rows.push({file,error:delta/union});
    } catch(e) {failed++; console.error(file,e.message);}
  }
  rows.sort((a,b)=>a.error-b.error);
  console.log({dir,count:rows.length,failed,warnings,median:rows[Math.floor(rows.length/2)]?.error,
    over5pct:rows.filter(r=>r.error>.05).length,worst:rows.slice(-5)});
  if(failed) process.exitCode=1;
}
