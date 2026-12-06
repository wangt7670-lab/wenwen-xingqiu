import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';
import { posix } from 'node:path';
import { crc32 } from 'node:zlib';
import { fail } from './http.mjs';
import { quizFields as fields, quizRequired as required } from '../public/v5-fields.js';

export const workbookLimit = 2 * 1024 * 1024;

function workbookParts(bytes) {
  return new Promise((resolve,reject) => {
    yauzl.fromBuffer(bytes,{lazyEntries:true},(error,zip) => {
      if(error){reject(error);return;}
      let inflated=0,actual=0;
      const names=new Set();
      const parts=new Map();
      zip.on('error',reject);
      zip.on('end',()=>{
        if(!names.has('xl/workbook.xml') || !names.has('[Content_Types].xml')) reject(Error('XLSX required'));
        else resolve(parts);
      });
      zip.on('entry',entry=>{
        inflated+=entry.uncompressedSize;
        if(names.has(entry.fileName)||names.size>=200||inflated>12*1024*1024||
          entry.generalPurposeBitFlag&1||/externalLinks|vbaProject|embeddings|\.bin$/i.test(entry.fileName)) {
          zip.close(); reject(Error('Unsupported Excel archive'));return;
        }
        names.add(entry.fileName);
        if(entry.fileName.endsWith('/')){zip.readEntry();return;}
        zip.openReadStream(entry,(streamError,stream)=>{
          if(streamError){zip.close();reject(streamError);return;}
          const chunks=[];
          const xml=/\.(?:xml|rels)$/i.test(entry.fileName);
          stream.on('error',error=>{zip.close();reject(error);});
          stream.on('data',chunk=>{
            actual+=chunk.length;
            if(actual>12*1024*1024)stream.destroy(Error('Workbook expands beyond limit'));
            else if(xml)chunks.push(chunk);
          });
          stream.on('end',()=>{
            if(xml)parts.set(entry.fileName,Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

function xml(bytes,events) {
  if(!bytes)throw Error('Missing workbook part');
  const parser=new SaxesParser({xmlns:true});
  parser.on('doctype',()=>{throw Error('Unexpected workbook doctype');});
  for(const [event,handler] of Object.entries(events))parser.on(event,handler);
  parser.write(new TextDecoder('utf-8', {fatal:true}).decode(bytes)).close();
}

const attribute=(tag,name)=>tag.attributes[name]?.value;

function parseWorksheet(parts) {
  let firstId,target;
  xml(parts.get('xl/workbook.xml'),{opentag:tag=>{
    if(tag.local==='sheet'&&!firstId)firstId=Object.values(tag.attributes).find(value=>value.local==='id'&&value.uri.endsWith('/relationships'))?.value;
  }});
  if(!firstId)throw Error('Workbook has no worksheets');
  xml(parts.get('xl/_rels/workbook.xml.rels'),{opentag:tag=>{
    if(tag.local==='Relationship'&&attribute(tag,'Id')===firstId&&attribute(tag,'TargetMode')!=='External')target=attribute(tag,'Target');
  }});
  const path=target?.startsWith('/')?target.slice(1):posix.join('xl',target??'');
  if(!/^xl\/worksheets\/[\w.-]+\.xml$/.test(path))throw Error('Invalid worksheet path');
  const shared=[];
  let item='',reading=false;
  if(parts.has('xl/sharedStrings.xml'))xml(parts.get('xl/sharedStrings.xml'),{
    opentag:tag=>{if(tag.local==='si')item='';if(tag.local==='t')reading=true;},
    text:value=>{if(reading)item+=value;},
    closetag:tag=>{if(tag.local==='t')reading=false;if(tag.local==='si')shared.push(item);}
  });

  const rows=new Map();
  let cell,field;
  const invalid=Symbol('not a plain Excel cell');
  xml(parts.get(path),{
    opentag:tag=>{
      if(tag.local==='c')cell={reference:attribute(tag,'r'),type:attribute(tag,'t'),value:'',formula:false};
      if(cell&&['v','t'].includes(tag.local))field=tag.local;
      if(cell&&tag.local==='f')cell.formula=true;
    },
    text:value=>{if(cell&&field)cell.value+=value;},
    closetag:tag=>{
      if(tag.local===field)field=null;
      if(tag.local!=='c'||!cell)return;
      const {reference,type,value,formula}=cell;
      cell=null;
      if(!value&&!formula)return;
      const match=reference?.match(/^([A-Z]{1,3})([1-9]\d{0,6})$/);
      if(!match)throw Error('Invalid cell position');
      const [,column,position]=match;
      const row=Number(position);
      let plain=invalid;
      if(!formula) {
        if(type==='s')plain=shared[Number(value)]??invalid;
        else if(type==='inlineStr'||type==='str')plain=value;
        else if((!type||type==='n')&&Number.isFinite(Number(value)))plain=Number(value);
      }
      if(!rows.has(row))rows.set(row,new Map());
      if(rows.get(row).has(column))throw Error('Duplicate cell position');
      rows.get(row).set(column,plain);
      if(rows.size>10001||rows.get(row).size>100)throw Error('Workbook has too many cells');
    }
  });
  return rows;
}

function canonicalHeader(value) {
  return typeof value==='string' ? value.trim().normalize('NFKC').replace(/\s+/gu,'') : '';
}

export async function readWorkbook(bytes) {
  let worksheet;
  try {
    if(!bytes.length||bytes.length>workbookLimit) fail(400,'Excel 檔案上限為 2 MiB。');
    worksheet=parseWorksheet(await workbookParts(bytes));
  } catch {
    fail(400,'無法讀取這份 .xlsx。請使用模板或 Excel 匯出格式，並檢查檔案大小。');
  }
  const columns=new Map();
  for(const [index,cell] of worksheet.get(1)??[]) {
    const heading=canonicalHeader(cell);
    const key=Object.keys(fields).find(field=>field===heading || canonicalHeader(fields[field])===heading);
    if(!key)continue;
    if(columns.has(key)) fail(400,`欄位重複。${fields[key]}`);
    columns.set(key,index);
  }
  const missing=required.filter(key=>!columns.has(key)).map(key=>fields[key]);
  if(missing.length) fail(400,`缺少必填欄位。${missing.join('、')}`);
  const rows=[];
  for(const [number,row] of [...worksheet.entries()].sort(([a],[b])=>a-b)) {
    if(number===1)continue;
    const cells=[...columns].map(([key,index])=>[key,row.get(index)??null]);
    const unsupported=[...row.values()].some(value=>typeof value!=='string'&&typeof value!=='number');
    if(!unsupported&&cells.every(([,value])=>value==null||(typeof value==='string'&&!value.trim()))) continue;
    if(rows.length===500) fail(400,'每次可導入最多 500 筆。');
    const invalid=cells.find(([,value])=>value!=null&&typeof value!=='string'&&typeof value!=='number');
    if(unsupported) rows.push({row:number,error:invalid?`「${fields[invalid[0]]}」請使用純文字或數字。`:'請移除這一列的公式或不支援的儲存格。',
      content:Object.fromEntries(cells.filter(([,value])=>typeof value==='string'||typeof value==='number'))});
    else rows.push({row:number,content:Object.fromEntries(cells)});
  }
  return rows;
}

// This writer emits one plain-text worksheet in an uncompressed ZIP. Formula-like
// prefixes are stored as literal strings and Excel never evaluates them.
const escapeXml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;'
}[char]));

function storeZip(parts) {
  const files = [], index = [];
  let offset = 0;
  for (const [path, xml] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const data = Buffer.from(xml);
    const checksum = crc32(data);
    const entry = Buffer.alloc(30);
    entry.writeUInt32LE(0x04034b50);
    entry.writeUInt16LE(20,4);
    entry.writeUInt32LE(checksum,14);
    entry.writeUInt32LE(data.length,18);
    entry.writeUInt32LE(data.length,22);
    entry.writeUInt16LE(name.length,26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20,4);
    entry.copy(record,6,4,28);
    record.writeUInt32LE(offset,42);
    files.push(entry,name,data);
    index.push(record,name);
    offset += entry.length + name.length + data.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(index.length/2,8);
  end.writeUInt16LE(index.length/2,10);
  end.writeUInt32LE(directory.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...files,directory,end]);
}

export function exportWorkbook(rows, worksheetTransform = value => value) {
  const sheetRows = [Object.values(fields), ...rows.map(row => Object.keys(fields).map(key => row[key]))];
  const sheet = sheetRows.map((row, index) => `<row r="${index+1}">${row.map((value, column) =>
    `<c r="${String.fromCharCode(65+column)}${index+1}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`).join('')}</row>`).join('');
  const sheets = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
  return storeZip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="rId1" Type="${relationships}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${sheets}" xmlns:r="${relationships}"><sheets><sheet name="考考你" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="rId1" Type="${relationships}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': worksheetTransform(`<worksheet xmlns="${sheets}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="3" width="40" customWidth="1"/><col min="4" max="7" width="18" customWidth="1"/></cols><sheetData>${sheet}</sheetData></worksheet>`)
  });
}
