"use strict";

const offlineStore = (() => {
  const scope = new URL("./", location.href);
  const name = `arcanblade-import:${scope.pathname}`;
  const storageFolder = encodeURIComponent(name);
  const available = window.isSecureContext && "indexedDB" in window;
  let database, queue = Promise.resolve();
  function exclusive(options, operation) {
    if (navigator.locks?.request) return navigator.locks.request(name, options, operation);
    const next = queue.then(() => {
      options.signal?.throwIfAborted();
      return operation();
    });
    queue = next.catch(() => {});
    return next;
  }

  function openDatabase() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 2);
      request.onupgradeneeded = ()=>{if(!request.result.objectStoreNames.contains("tracks"))request.result.createObjectStore("tracks",{keyPath:"id"});request.result.createObjectStore("audio");}
      request.onblocked = () => reject(new DOMException("请关闭其他播放器窗口后重试","BlockedError"));
      request.onsuccess = () => {
        request.result.onversionchange = () => { request.result.close(); database = null; };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => {
      database = null;
      throw error;
    });
    return database;
  }

  async function index(mode, action) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("tracks", mode);
      const request = action(transaction.objectStore("tracks"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async function getFile(record) {
    if(record.file.startsWith("db:")){
      const db=await openDatabase();
      const bytes=await new Promise((resolve,reject)=>{
        const req=db.transaction("audio").objectStore("audio").get(record.file);
        req.onsuccess=()=>resolve(req.result);
        req.onerror=()=>reject(req.error);
      });
      if(bytes?.byteLength!==record.size) throw Error("音频缺失");
      return new Blob([bytes],{type:record.mime});
    }
    const root = await directory();
    const file = await (await root.getFileHandle(record.file)).getFile();
    if (file.size !== record.size) throw new Error("已保存文件不完整。");
    return file;
  }

  async function directory() {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(storageFolder, { create: true });
  }

  async function removeFile(file) {
    if(file.startsWith("db:")){
      const db=await openDatabase();
      return new Promise((resolve,reject)=>{
        const tx=db.transaction("audio","readwrite");
        tx.objectStore("audio").delete(file);
        tx.oncomplete=resolve;
        tx.onabort=()=>reject(tx.error);
      });
    }
    const root = await directory();
    await root.removeEntry(file).catch(error => {
      if (error.name !== "NotFoundError") throw error;
    });
  }

  async function remove(record) {
    const current = await index("readonly", store => store.get(record.id));
    if (current?.file !== record.file) return;
    await removeFile(record.file);
    await index("readwrite", store => store.delete(record.id));
  }

  // Use a distinct key namespace so existing version 2 databases need no migration.
  async function artwork(id, value) {
    const db = await openDatabase();
    return new Promise((resolve,reject)=>{
      const tx = db.transaction("audio",value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("audio"), key = "art:" + id;
      const req = value === undefined ? store.get(key) : value === null ? store.delete(key) : store.put(value,key);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  }
  async function withArt(records) {
    const ids = [...new Set(records.map(r=>r.workId))];
    const covers = new Map(await Promise.all(ids.map(async id=>[id,await artwork(id)])));
    for(const r of records) {
      r.originalCover = r.coverCrc === 0 && !r.zipCover ? null : r.cover;
      r.cover = covers.get(r.workId) || r.originalCover;
    }
    return records;
  }
  async function removeWorks(records) {
    return exclusive({}, async () => {
      for (const record of records) {
        try {
          await remove(record);
        } catch {
          // Continue with other tracks. The index retains failed entries for retry.
        }
      }
      const left = await index("readonly", store => store.getAll());
      for(const id of new Set(records.map(r=>r.workId))) {
        if(!left.some(r=>r.workId===id)) await artwork(id,null);
      }
      return withArt(left);
    });
  }

  function writeAudio(source, file, size, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("offline-download.js", scope));
      const cancel = () => worker.postMessage({ cancel: true });
      const finish = () => {
        signal.removeEventListener("abort", cancel);
        worker.terminate();
      };
      worker.onmessage = ({ data }) => {
        finish();
        if (data.error) reject(new DOMException(data.error, data.name));
        else resolve(data);
      };
      worker.onerror = () => {
        finish();
        reject(new Error("无法写入手机存储。"));
      };
      signal.addEventListener("abort", cancel, { once: true });
      worker.postMessage({ ...source, directory: storageFolder, file, size });
    });
  }

  async function save(record, source, signal) {
    if(source.local){
      const db=await openDatabase();
      const previous=await index("readonly",store=>store.get(record.id));
      const bytes=await source.blob.arrayBuffer();
      signal.throwIfAborted();
      if(!bytes.byteLength || bytes.byteLength!==record.size) throw Error("音频为空或不完整");
      const file="db:"+record.id;
      await new Promise((resolve,reject)=>{
        const tx=db.transaction(["tracks","audio"],"readwrite");
        tx.oncomplete=resolve;
        tx.onabort=()=>reject(tx.error);
        tx.objectStore("audio").put(bytes,file);
        tx.objectStore("tracks").put({...record,file,mime:source.mime});
      });
      return previous?"updated":"added";
    }
    const file = crypto.randomUUID();
    try {
      const previous = await index("readonly", store => store.get(record.id));
      if (!record.workFolderName && previous?.workFolderName) record.workFolderName = previous.workFolderName;
      record.directory ??= previous?.directory;
      if (previous && previous.crc === record.crc && previous.size === record.size
          && previous.mime === source.mime) source.previous = await getFile(previous).catch(() => null);
      if (!source.previous) {
        const estimate = await navigator.storage.estimate?.().catch(() => null);
        if (estimate && estimate.quota - estimate.usage < record.size)
          throw new DOMException("手机存储空间不足。", "QuotaExceededError");
      }
      const result = await writeAudio(source, file, record.size, signal);
      signal.throwIfAborted();
      if (result.unchanged) {
        if (JSON.stringify(previous.subtitles) === JSON.stringify(record.subtitles)
            && previous.coverCrc === record.coverCrc && previous.workName === record.workName
            && (previous.workFolderName || "") === record.workFolderName
            && previous.directory === record.directory && previous.trackName === record.trackName
            && previous.order === record.order) return "skipped";
        await index("readwrite", store => store.put({ ...record, mime: previous.mime, file: previous.file }));
        return "updated";
      }
      await getFile({ file, size: record.size });
      signal.throwIfAborted();
      await index("readwrite", store => store.put({ ...record, mime: result.mime, file }));
      if (previous) await removeFile(previous.file).catch(() => {});
      return previous ? "updated" : "added";
    } catch (error) {
      await removeFile(file).catch(() => {});
      throw error;
    }
  }

  return {
    available, getFile, removeWorks, artwork,
    remove: record => exclusive({}, () => remove(record)),
    trackKeys: async () => new Set(await index("readonly",store=>store.getAllKeys())),
    async importPackage(pack, signal, progress, onlyNew = false) {
      return exclusive({ signal }, async () => {
        for (const track of pack.tracks) {
          signal.throwIfAborted();
          if (onlyNew && await index("readonly",store=>store.getKey(pack.workId+"/"+track.id))) {
            progress("skipped");
            continue;
          }
          const subtitles = await pack.readSubtitles(track.subtitles);
          const outcome = await save({ id: `${pack.workId}/${track.id}`, workId: pack.workId, workName: pack.workName,
            workFolderName: pack.workFolderName, trackName: track.name, directory: track.directory, order: track.order,
            size: track.entry.size, crc: track.entry.crc,
            subtitles, cover: pack.cover, zipCover: !!pack.zipCover, coverCrc: pack.coverCrc },
          { local: !!track.entry.read, blob: track.entry.blob ?? await track.entry.read(signal), expectedCrc: track.entry.crc, mime: track.mime }, signal);
          progress(outcome);
        }
      });
    },
    list: async () => withArt(await index("readonly", store => store.getAll())),
    async prepare() {
      await openDatabase();
      await index("readonly", store => store.count());
    },
    async cachePage() {
      if (!navigator.serviceWorker) throw new DOMException("无页面缓存","NotSupportedError");
      const current = await navigator.serviceWorker.getRegistration(scope);
      if (current?.active && current.scope===scope.href) current.update().catch(()=>{});
      if (current?.scope !== scope.href || !current.active) {
        const registration = await navigator.serviceWorker.register(new URL("offline.js", scope));
        if (!registration.active) await new Promise((resolve, reject) => {
          const worker = registration.installing || registration.waiting;
          if (!worker) {
            reject(new Error("无法安装离线页面。"));
            return;
          }
          const timeout = setTimeout(() => finish(new Error("安装离线页面超时。")), 45000);
          function finish(error) {
            clearTimeout(timeout);
            worker.removeEventListener("statechange", check);
            if (error) reject(error);
            else resolve();
          }
          function check() {
            if (worker.state === "activated") finish();
            if (worker.state === "redundant") finish(new Error("无法安装离线页面。"));
          }
          worker.addEventListener("statechange", check);
          check();
          check();
        });
      }
    },
    async cleanFiles() {
      if (!navigator.locks?.request || !navigator.storage?.getDirectory) return;
      const root = await directory().catch(()=>null); if(!root)return;
      await navigator.locks.request(name, { ifAvailable: true }, async lock => {
        if (!lock) return;
        const known = new Set((await index("readonly", store => store.getAll())).map(record => record.file));
        for await (const entry of root.values()) {
          if (entry.kind === "file" && /^[a-f0-9-]{36}$/.test(entry.name) && !known.has(entry.name)) {
            await removeFile(entry.name);
          }
        }
      });
    }
  };
})();
