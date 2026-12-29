"use strict";
zip.configure({useWebWorkers:false,useCompressionStream:true});
const localImport = (() => {
  const ext = path => path.split(".").pop().toLowerCase();
  const base = path => path.split("/").pop().replace(/\.[^.]+$/, "");
  const norm = s => s.normalize("NFC").toLowerCase();
  const dir = path => path.slice(0,path.lastIndexOf("/")+1);
  const audio = f => Object.hasOwn(offlineZip.audioTypes,ext(f.name));
  const sub = f => ["srt","vtt","lrc"].includes(ext(f.name));
  const key = f => norm(base(f.name).replace(/\.(mp3|wav|flac|m4a)$/i,""));
  const ms = s => Math.round(s.replace(",",".").split(":").reduce((n,x)=>n*60+Number(x),0)*1000);
  async function subtitles(f,signal){
    if(!f) return {state:"none",entries:[]};
    if(f.size>8388608) throw Error("字幕超过 8 MB");
    const bytes=await (await f.read(signal)).arrayBuffer();
    let str;
    try {str=new TextDecoder(new Uint8Array(bytes)[0]===255?"utf-16le":"utf-8",{fatal:true}).decode(bytes)}
    catch {str=new TextDecoder("gb18030").decode(bytes)}
    str=str.replace(/\r\n?/g,"\n").trim();
    const entries=[];
    if(ext(f.name)==="lrc"){
      const offset=Number(str.match(/\[offset:([+-]?\d+)\]/i)?.[1]||0);
      for(const line of str.split("\n")){
        const body=line.replace(/\[[^\]]+\]/g,"").trim();
        for(const m of line.matchAll(/\[(\d+:\d+(?:\.\d+)?)\]/g))
          if(body) entries.push([Math.max(0,ms(m[1])-offset),0,body]);
      }
      entries.sort((a,b)=>a[0]-b[0]);
      entries.forEach((e,i)=>e[1]=entries[i+1]?.[0]??e[0]+10000);
    } else {
      for(const block of str.split(/\n[ \t]*\n+/)){
        const m=block.match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)[^\n]*\n([\s\S]+)/m);
        if(m && ms(m[2])>=ms(m[1])) entries.push([ms(m[1]),ms(m[2]),m[3].replace(/<[^>]+>/g,"").trim()]);
      }
      entries.sort((a,b)=>a[0]-b[0]);
    }
    if(!entries.length) throw Error(f.name+" 无有效时间轴，请检查字幕格式");
    return {state:"ready",entries};
  }
  function group(files){
    const loose=files.filter(f=>audio(f)||sub(f));
    const packs=files.filter(f=>ext(f.name)==="zip");
    if(loose.length) packs.unshift({name:"本地文件",loose});
    return packs.length?packs:files;
  }
  async function inspect(file,signal,known){
    let items;
    if(file.items) items=file.items;
    else if(file.loose) items=file.loose.map(f=>({name:f.name,size:f.size,read:()=>f}));
    else {
      if(ext(file.name)!=="zip") throw Error("请选择音频和字幕，或 ZIP 文件");
      items=await zipItems(file,signal);
      if(!items) return offlineZip.inspect(file);
    }
    const songs=items.filter(audio).sort((a,b)=>a.name.localeCompare(b.name,"zh",{numeric:true}));
    const subs=items.filter(sub);
    if(!songs.length) throw Error("请同时选择音频和字幕，或选择含音频的 ZIP");
    const workName=file.items?file.name:file.loose?(songs.length===1?base(songs[0].name):prompt("本次导入的作品名称",base(songs[0].name))?.trim()):base(file.name);
    if(!workName) throw Error("未填写作品名，已取消");
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([workName,...songs.map(s=>s.name)])));
    const workId=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");
    // The existing work ID includes the name and ordered relative audio paths.
    if(known && songs.every((_,i)=>known.has(workId+"/"+(i+1)))) return {alreadySaved:songs.length};
    let cover = null;
    const rank = f => {
      const name = norm(base(f.name));
      return /^(cover|封面|表紙)$/.test(name) ? 0 : /^(front|folder|jacket|cover|封面)/.test(name) ? 1 : 2;
    };
    const images = items.filter(f=>/\.(jpe?g|png|webp|gif|avif)$/i.test(f.name) && f.size <= 16777216)
      .sort((a,b)=>rank(a)-rank(b) || a.name.length-b.name.length);
    for(const img of images.slice(0,5)) {
      try { cover = await prepareArtwork(await img.read(signal)); break; }
      catch { signal.throwIfAborted(); }
    }
    let matched=0;
    const tracks=songs.map((s,i)=>{
      let candidates=subs.filter(t=>key(t)===key(s));
      const same=candidates.filter(t=>dir(t.name)===dir(s.name));
      const subtitle=same[0] || (candidates.length===1?candidates[0]:null);
      if(subtitle) matched++;
      return {id:String(i+1),name:base(s.name),order:i,directory:dir(s.name).slice(0,-1)||".",entry:s,
        mime:offlineZip.audioTypes[ext(s.name)],subtitles:subtitle};
    });
    return {workId,workName,workFolderName:workName,cover,zipCover:!!cover,coverCrc:0,tracks,matched,readSubtitles:f=>subtitles(f,signal)};
  }
  async function zipItems(file,signal){
      const reader=new zip.ZipReader(new zip.BlobReader(file));
      const list=await reader.getEntries({signal});
      if(list.some(e=>e.filename==="manifest.json") && list.some(e=>/^audio-\d+\./.test(e.filename))) return null;
      if(list.length>10000) throw Error("压缩包文件太多，请分批导入");
      return list.filter(e=>!e.directory&&!/(^|\/)(__MACOSX|\.)/.test(e.filename)).map(e=>({
        name:e.filename,size:e.uncompressedSize,crc:e.signature,
        async read(signal){
          if(e.encrypted) throw Error("请先解密 ZIP");
          if(e.uncompressedSize>536870912) throw Error("单条音频超过 512 MB，请解压后直接导入");
          return e.getData(new zip.BlobWriter(),{signal,checkSignature:true});
        }
      }));

  }
  async function folders(files,archive,signal){
    let root, items;
    if(archive){
      root=base(files[0].name);
      items=await zipItems(files[0],signal);
      if(!items) return files;
    }else{
      items=files.map(f=>({name:f.webkitRelativePath,size:f.size,read:()=>f}));
      if(!items.some(f=>f.name?.includes("/"))) throw Error("未取得目录路径，请改用「导入总目录 ZIP」。");
    }
    signal.throwIfAborted();
    items=items.map(f=>({...f,name:(f.name||"").replaceAll("\\","/").replace(/^(?:\.\/)+/,"")}))
      .filter(f=>!f.name.split("/").some(p=>!p||p.startsWith(".")||p==="__MACOSX"));
    const paths=items.filter(audio).map(f=>f.name);
    if(!paths.length) throw Error("目录中没有可用音频，请选择包含 MP3、M4A、WAV 或 FLAC 的文件夹。");
    const first=paths[0].split("/")[0];
    if(!archive || paths.every(path=>path.startsWith(first+"/")) && items.every(f=>f.name.startsWith(first+"/")||!sub(f)&&!f.name.includes("/"))){
      root=first;
      items=items.filter(f=>f.name.startsWith(first+"/")).map(f=>({...f,name:f.name.slice(first.length+1)}));
    }
    const groups=new Map();
    for(const item of items){
      const i=item.name.indexOf("/");
      const folder=i<0?"":item.name.slice(0,i);
      if(!groups.has(folder)) groups.set(folder,[]);
      groups.get(folder).push({...item,name:item.name.slice(i+1)});
    }
    const result=[];
    for(const [folder,entries] of groups){
      if(entries.some(audio)) result.push({name:folder||root,items:entries});
    }
    return result.sort((a,b)=>a.name.localeCompare(b.name,"zh",{numeric:true}));
  }
  return {group,inspect,folders};
})();
