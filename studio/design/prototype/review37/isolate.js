// The packaged review never connects to a Host or persists application preferences.
for(const name of ['localStorage','sessionStorage']){
 const map=new Map()
 Object.defineProperty(window,name,{value:{get length(){return map.size},clear:()=>map.clear(),key:i=>Array.from(map.keys())[i],getItem:key=>map.get(key)??null,setItem:(key,v)=>map.set(key,String(v)),removeItem:key=>map.delete(key)}})
}
window.open=()=>{window.notice?.('外部窗口仅在正式版中打开');return null}
document.addEventListener('click',e=>{if(e.target.closest('a[href],a[download]')){e.preventDefault();window.notice?.('离线预览不会打开外部链接或下载文件')}},true)
window.amo={hdr:{get:async()=>({enabled:false,active:false}),set:async enabled=>({enabled,active:false})},platform:'win32',version:'预览'}
window.fetch=async()=>{throw Error('预览未连接后台')}
