import express from 'express';
import {Buffer} from 'node:buffer';
import {createHash,randomUUID} from 'node:crypto';
import {createEvidenceThumbnail,inspectEvidenceImage,isEvidenceThumbnail} from './evidence-image.js';
import {parsePagination} from './catalog.js';
import {CONTEXT_SPECS,contextFail,liveActor,lockContext,resolveContextAccess,targetIdForEvidenceRow} from './evidence-contexts.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail=contextFail;
const identifier=value=>{if(typeof value!=='string'||!UUID.test(value))throw fail(400,'INVALID_ID');return value.toLowerCase();};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const dto=row=>({id:row.id,status:row.status,contentType:row.content_type,byteSize:row.byte_size,width:row.width,height:row.height,createdAt:row.created_at.toISOString()});
// Deliberate bounded buffering: at most 5 MiB per file. No public URLs, file paths or user filenames.
async function transaction(pool,work){
  const db=await pool.connect();let broken=false;
  try{await db.query('BEGIN');const result=await work(db);await db.query('COMMIT');return result;}
  catch(error){try{await db.query('ROLLBACK');}catch{broken=true;}throw error;}
  finally{db.release(broken);}
}
export function createEvidenceRouter({pool,authenticate,store=null}){
  if(typeof pool?.connect!=='function'||typeof authenticate!=='function')throw new TypeError('Evidence requires database and authentication');
  if(store!==null&&(['put','get','remove'].some(key=>typeof store[key]!=='function')||
    (store.inlineThumbnails&&typeof store.putThumbnail!=='function')))throw new TypeError('Invalid evidence storage');
  async function removeStored(key){
    try{await store.remove(key);}catch{/* orphan remains private; no success claim */}
    if(store.inlineThumbnails){
      try{await store.remove(key,{thumbnail:true});}catch{/* best-effort orphan cleanup */}
    }
  }
  const router=express.Router();
  const handle=work=>async(req,res,next)=>{
    try{
      if(!req.actor||typeof req.actor.id!=='string'||!UUID.test(req.actor.id)||!Array.isArray(req.actor.roles))throw fail(401,'UNAUTHENTICATED');
      res.set('Cache-Control','private, no-store');await work(req,res,next);
    }catch(error){
      if(error.status)return res.status(error.status).json({error:{code:error.code}});
      if(error.code==='23001')return res.status(409).json({error:{code:'STATE_CHANGED'}});
      if(error.code==='STORAGE_UNAVAILABLE')return res.status(503).json({error:{code:'STORAGE_UNAVAILABLE'}});
      if(/^(08|57P01|53300|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)/.test(error.code??''))return res.status(503).json({error:{code:'DB_UNAVAILABLE'}});
      next(error);
    }
  };
  for(const spec of Object.values(CONTEXT_SPECS)){
    const {contextType,routePath,targetColumn}=spec;
    const access=handle(async(req,res,next)=>{
      req.evidenceTarget=identifier(req.params.id);
      await resolveContextAccess(pool,contextType,req.evidenceTarget,req.actor,{write:true});
      if(!store)throw fail(503,'STORAGE_UNAVAILABLE');
      const type=req.get('Content-Type');
      if(!['image/jpeg','image/png'].includes(type))throw fail(415,'UNSUPPORTED_MEDIA_TYPE');
      if(req.get('Content-Encoding')&&req.get('Content-Encoding')!=='identity')throw fail(415,'UNSUPPORTED_MEDIA_TYPE');
      req.evidenceType=type;
      next();
    });
    router.post(routePath,authenticate,access,express.raw({type:()=>true,limit:5242880,inflate:false}),handle(async(req,res)=>{
      const bytes=req.body;
      const dimensions=inspectEvidenceImage(bytes,req.evidenceType),sha=hash(bytes);
      const created=await transaction(pool,async db=>{
        await resolveContextAccess(db,contextType,req.evidenceTarget,req.actor,{write:true,lock:true});
        const duplicate=(await db.query(
          `SELECT * FROM dispatch.evidence WHERE context_type=$1 AND ${targetColumn}=$2 AND uploader_id=$3 AND sha256=$4 AND status IN ('PENDING','UPLOADED')`,
          [contextType,req.evidenceTarget,req.actor.id,sha],
        )).rows[0];
        if(duplicate){if(duplicate.status==='PENDING')throw fail(409,'UPLOAD_PENDING');return {row:duplicate,replay:true};}
        // Security/storage cap only, not a survey-derived business rule. Failed attempts retain audit rows.
        const count=(await db.query(
          `SELECT count(*)::int n FROM dispatch.evidence WHERE context_type=$1 AND ${targetColumn}=$2 AND status IN ('PENDING','UPLOADED')`,
          [contextType,req.evidenceTarget],
        )).rows[0].n;
        if(count>=10)throw fail(409,'EVIDENCE_LIMIT');
        const id=randomUUID(),key=`${req.evidenceTarget}/${id}/${sha}`;
        const {rows}=await db.query(
          `INSERT INTO dispatch.evidence(id,context_type,${targetColumn},uploader_id,status,content_type,byte_size,width,height,sha256,object_key)
           VALUES($1,$2,$3,$4,'PENDING',$5,$6,$7,$8,$9,$10) RETURNING *`,
          [id,contextType,req.evidenceTarget,req.actor.id,req.evidenceType,bytes.length,dimensions.width,dimensions.height,sha,key],
        );
        return {row:rows[0],replay:false};
      });
      if(created.replay)return res.json({evidence:dto(created.row)});
      const row=created.row;let stored;
      try{
        const thumb=store.inlineThumbnails?await createEvidenceThumbnail(bytes,row.object_key):null;
        stored=await store.put(row.object_key,bytes,row.content_type);
        if(thumb)await store.putThumbnail(row.object_key,thumb);
      }catch(error){
        const failed=await pool.query("UPDATE dispatch.evidence SET status='FAILED' WHERE id=$1 AND status='PENDING'",[row.id]);
        if(failed.rowCount)await removeStored(row.object_key);
        if(error.code==='INVALID_IMAGE')throw error;
        throw fail(503,'STORAGE_UNAVAILABLE');
      }
      // Commit outcome may be unknown; retain private bytes so a retry can inspect the hash-bound row.
      const final=await transaction(pool,async db=>{
        let stateError=null;
        try{
          await lockContext(db,contextType,req.evidenceTarget);
          // Roles are locked and re-read after the case locks, so a concurrent revocation fails closed.
          await resolveContextAccess(db,contextType,req.evidenceTarget,await liveActor(db,req.actor.id),{write:true});
        }catch(error){
          if(!error.status)throw error;
          stateError=error;
        }
        const current=(await db.query('SELECT * FROM dispatch.evidence WHERE id=$1 FOR UPDATE',[row.id])).rows[0];
        if(current.status==='UPLOADED')return {row:current,replay:true};
        if(stateError||current.status!=='PENDING'){
          const failed=await db.query("UPDATE dispatch.evidence SET status='FAILED' WHERE id=$1 AND status='PENDING'",[row.id]);
          return {cleanup:failed.rowCount>0,error:stateError||fail(409,'STATE_CHANGED')};
        }
        return {row:(await db.query(`UPDATE dispatch.evidence SET status='UPLOADED',etag=$2,blob_version=$3,uploaded_at=clock_timestamp()
          WHERE id=$1 RETURNING *`,[row.id,stored.etag,stored.versionId])).rows[0]};
      });
      if(!final.row){if(final.cleanup)await removeStored(row.object_key);throw final.error;}
      res.status(final.replay?200:201).json({evidence:dto(final.row)});
    }));
    router.get(routePath,authenticate,handle(async(req,res)=>{
      const targetId=identifier(req.params.id);
      const {limit,offset}=parsePagination(req.query);
      const {scope}=await resolveContextAccess(pool,contextType,targetId,req.actor);
      const {rows}=await pool.query(
        `SELECT * FROM dispatch.evidence WHERE context_type=$1 AND ${targetColumn}=$2 AND status='UPLOADED' ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4`,
        [contextType,targetId,limit,offset],
      );
      res.json({items:rows.map(dto),limit,offset,canUpload:scope.canUpload,storageAvailable:store!==null});
    }));
  }
  const verifyRowReadAccess=async(row,actor)=>{
    const contextType=row.context_type||'DISPUTE';
    const targetId=targetIdForEvidenceRow(row);
    await resolveContextAccess(pool,contextType,targetId,actor);
  };
  for(const kind of ['content','thumbnail'])router.get(`/api/evidence/:id/${kind}`,authenticate,handle(async(req,res)=>{
    const row=(await pool.query("SELECT * FROM dispatch.evidence WHERE id=$1 AND status='UPLOADED'",[identifier(req.params.id)])).rows[0];
    if(!row)throw fail(404,'NOT_FOUND');await verifyRowReadAccess(row,req.actor);
    if(!store)throw fail(503,'STORAGE_UNAVAILABLE');
    const thumbnail=kind==='thumbnail';
    const getOriginal=async()=>{
      const original=await store.get(row.object_key,{maxBytes:row.byte_size});
      if(!original)throw fail(404,'CONTENT_UNAVAILABLE');
      if(!Buffer.isBuffer(original.bytes)||original.contentType!==row.content_type||
        original.bytes.length!==row.byte_size||hash(original.bytes)!==row.sha256)throw fail(503,'STORAGE_UNAVAILABLE');
      return original;
    };
    let result=thumbnail?await store.get(row.object_key,{thumbnail:true}):await getOriginal();
    if(thumbnail&&!result&&store.inlineThumbnails){
      const original=await getOriginal();
      let bytes;
      try{bytes=await createEvidenceThumbnail(original.bytes,row.object_key);}
      catch(error){if(error.code==='INVALID_IMAGE')throw fail(503,'STORAGE_UNAVAILABLE');throw error;}
      await verifyRowReadAccess(row,req.actor);
      await store.putThumbnail(row.object_key,bytes);
      result={bytes,contentType:'image/jpeg'};
    }
    if(!result)throw fail(404,'THUMBNAIL_PENDING');
    if(thumbnail&&(result.contentType!=='image/jpeg'||!isEvidenceThumbnail(result.bytes)))throw fail(503,'STORAGE_UNAVAILABLE');
    await verifyRowReadAccess(row,req.actor);
    res.set({'Content-Type':thumbnail?'image/jpeg':row.content_type,'X-Content-Type-Options':'nosniff','Content-Disposition':thumbnail?'inline':'attachment'});
    res.append('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send(result.bytes);
  }));
  return router;
}
