type GroupValue = string | number | boolean | null
type Properties = Record<string,unknown> | null | undefined
const own = (obj:Properties,key:string):unknown => obj && Object.hasOwn(obj,key) ? obj[key] : null

class NumericStats {
  count=0; missing=0; nonNumeric=0
  private sum=0; private correction=0; private min=Infinity; private max=-Infinity
  add(value:unknown) {
    if(value==null){ this.missing++;return }
    if(typeof value!=='number'||!Number.isFinite(value)){ this.nonNumeric++;return }
    const sum=this.sum+value
    if(!Number.isFinite(sum)) throw new RangeError('Selected numeric values exceed the finite sum range')
    this.correction += Math.abs(this.sum)>=Math.abs(value) ? (this.sum-sum)+value : (value-sum)+this.sum
    this.sum=sum
    this.count++;this.min=Math.min(this.min,value);this.max=Math.max(this.max,value)
  }
  result() {
    const sum=this.sum+this.correction
    if(!Number.isFinite(sum)) throw new RangeError('Selected numeric values exceed the finite sum range')
    return {count:this.count,missing:this.missing,nonNumeric:this.nonNumeric,sum,
      min:this.count?this.min:null,max:this.count?this.max:null,mean:this.count?sum/this.count:null}
  }
}
export class SelectionStats {
  private count=0
  private readonly geometryTypes=new Map<string,number>()
  private readonly numeric?:NumericStats
  private readonly groups=new Map<GroupValue,{count:number,numeric?:NumericStats}>()
  constructor(private readonly field?:string,private readonly groupBy?:string) {
    if(field!==undefined) this.numeric=new NumericStats()
  }
  add(geometryType:string,properties:Properties) {
    this.count++
    this.geometryTypes.set(geometryType,(this.geometryTypes.get(geometryType)??0)+1)
    const number=this.field===undefined?null:own(properties,this.field)
    this.numeric?.add(number)
    if(this.groupBy===undefined) return
    const value=own(properties,this.groupBy)??null
    if(!(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)))
      throw new TypeError('groupBy requires scalar JSON values; nested arrays and objects are unsupported')
    let group=this.groups.get(value)
    if(!group){
      if(this.groups.size>=100) throw new RangeError('groupBy exceeds the 100-group limit')
      group={count:0,...(this.numeric ? {numeric:new NumericStats()}: {})}
      this.groups.set(value,group)
    }
    group.count++; group.numeric?.add(number)
  }
  result() {
    return {count:this.count,geometryTypes:Object.fromEntries(this.geometryTypes),
      ...(this.numeric ? {numeric:this.numeric.result()}: {}),
      ...(this.groupBy===undefined ? {}:{groups:Array.from(this.groups,([value,g])=>({value,count:g.count,...(g.numeric?{numeric:g.numeric.result()}:{})}))})}
  }
}
