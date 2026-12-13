// This file is a standalone worker entry in both src/ and dist/. Do not
// import the application or take any lock on the control database here.
import {DatabaseSync} from 'node:sqlite';
import {parentPort,workerData} from 'node:worker_threads';

const {filename,limit,ttlMs}=workerData as {filename:string;limit:number;ttlMs:number};
const port=parentPort!;
const db=new DatabaseSync(filename);
const APP_ID=0x4d435454; // MCTT, never the control-plane application ID
db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON');

function transaction(write:()=>void){
  db.exec('BEGIN IMMEDIATE');
  try{write();db.exec('COMMIT');}
  catch(error){
    if(db.isTransaction)db.exec('ROLLBACK');
    throw error;
  }
}
transaction(()=>{
  const owner=db.prepare('PRAGMA application_id').get()?.application_id;
  const version=db.prepare('PRAGMA user_version').get()?.user_version;
  if(owner===APP_ID&&version===1)return;
  if(owner!==0||version!==0||db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())throw Error('foreign trace store');
  db.exec('PRAGMA application_id='+APP_ID+'; PRAGMA user_version=1;'+
    'CREATE TABLE gateway_traces(seq INTEGER PRIMARY KEY, recorded_at INTEGER NOT NULL,'+
    ' payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB))<=49152)) STRICT');
});
if(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode!=='wal')throw Error('trace WAL unavailable');
db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=1048576');
const pageSize=Number(db.prepare('PRAGMA page_size').get()?.page_size);
db.exec('PRAGMA max_page_count='+Math.floor(32*1024*1024/pageSize));
const insert=db.prepare('INSERT INTO gateway_traces(recorded_at,payload) VALUES(?,?)');
const expire=db.prepare('DELETE FROM gateway_traces WHERE recorded_at<=? OR recorded_at>?');
const trim=db.prepare('DELETE FROM gateway_traces WHERE seq<=(SELECT seq FROM gateway_traces ORDER BY seq DESC LIMIT 1 OFFSET ?)');
function write(rows:{at:number;entry:unknown}[]){
  const now=Date.now();
  transaction(()=>{
    for(const {at,entry} of rows)insert.run(at,JSON.stringify(entry));
    expire.run(now-ttlMs,now);
    trim.run(limit);
  });
}
write([]);
port.postMessage({type:'ready',rows:db.prepare(
  'SELECT recorded_at AS at,CASE WHEN length(CAST(payload AS BLOB))<=49152 THEN payload END AS payload '+
  'FROM gateway_traces ORDER BY seq LIMIT ?').all(limit)});

const sweep=setInterval(()=>{
  try{write([]);port.postMessage({type:'sweep',ok:true});}
  catch{port.postMessage({type:'sweep',ok:false});}
},60_000);
port.on('message',message=>{
  if(message===null){clearInterval(sweep);db.close();port.close();return;}
  try{write(message);port.postMessage({type:'saved',ok:true});}
  catch{port.postMessage({type:'saved',ok:false});}
});
