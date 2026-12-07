let opening;

function database() {
  opening ??= new Promise((resolve,reject)=>{
    const request = indexedDB.open('wenwen-stage-audio',1);
    request.onupgradeneeded = ()=>request.result.createObjectStore('recordings');
    request.onsuccess = ()=>resolve(request.result);
    request.onerror = ()=>reject(new Error('这个浏览器无法保存录音。'));
  });
  return opening;
}

async function audioRequest(mode, operation) {
  const db = await database();
  return new Promise((resolve,reject)=>{
    const transaction = db.transaction('recordings',mode);
    const request = operation(transaction.objectStore('recordings'));
    transaction.oncomplete = ()=>resolve(request.result);
    transaction.onerror = ()=>reject(new Error('录音读取或保存失败。'));
    transaction.onabort = ()=>reject(new Error('录音保存已中断。'));
  });
}

export const saveStageAudio = (key,blob)=>audioRequest('readwrite',store=>store.put(blob,key));
export const getStageAudio = key=>audioRequest('readonly',store=>store.get(key));

const supported = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'];
export async function startStageRecording(onStop,onError,limit = 60000) {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder==='undefined') {
    throw new Error('当前浏览器不支持录音，可以改用文字。');
  }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({audio:true}); }
  catch { throw new Error('无法使用麦克风。请检查麦克风权限，或改用文字。'); }
  const release = ()=>stream.getTracks().forEach(track=>track.stop());
  const mimeType = supported.find(type=>MediaRecorder.isTypeSupported(type));
  let recorder;
  try {
    recorder = new MediaRecorder(stream,{...(mimeType ? {mimeType} : {}),audioBitsPerSecond:48000});
  } catch {
    release();
    throw new Error('当前设备无法开始录音，可以改用文字。');
  }
  const chunks = [];
  let canceled = false;
  let cutoff;
  recorder.ondataavailable = event=>{ if (event.data.size) chunks.push(event.data); };
  recorder.onerror = ()=>{
    canceled = true;
    clearTimeout(cutoff);
    release();
    onError(new Error('录音已中断，可以重录或改用文字。'));
  };
  recorder.onstop = ()=>{
    clearTimeout(cutoff);
    release();
    if (canceled) return;
    const blob = new Blob(chunks,{type:(recorder.mimeType || chunks[0]?.type || 'audio/webm').split(';')[0]});
    if (blob.size) onStop(blob);
    else onError(new Error('没有录到声音，请重试。'));
  };
  const stop = ()=>{ if (recorder.state==='recording') recorder.stop(); };
  try { recorder.start(); }
  catch {
    release();
    throw new Error('录音启动失败，可以改用文字。');
  }
  cutoff = setTimeout(stop,limit);
  return {stop,cancel:()=>{ canceled=true; stop(); release(); }};
}

export async function stageAudioForShare(key) {
  if (!key) return null;
  const blob = await getStageAudio(key);
  if (!blob) throw new Error('找不到这段录音，请重新录制。');
  if (blob.size>420*1024) throw new Error('分享的每段录音最多 420 KB，请缩短录音。');
  const url = await new Promise((resolve,reject)=>{
    const reader = new FileReader();
    reader.onload = ()=>resolve(reader.result);
    reader.onerror = ()=>reject(new Error('无法读取录音。'));
    reader.readAsDataURL(blob);
  });
  return {mime:blob.type,data:url.slice(url.indexOf(',')+1)};
}
