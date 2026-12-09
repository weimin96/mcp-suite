interface Issue { code:string; path:string; message:string; coordinate?:number[] }
const labels:Record<string,string>={
  duplicate_vertex:'两个相邻顶点重合，请移除重复点',
  self_intersection:'线或边界自相交，请调整交叉处的顶点',
  hole_outside_shell:'孔洞位于外环之外',
  nested_holes:'同一多边形的孔洞不能互相包含',
  disconnected_interior:'多边形内部不连通',
  nested_shells:'多边形外环相互嵌套',
  duplicate_rings:'存在重复的环',
  too_few_vertices:'顶点数不足',
  ring_not_closed:'环未闭合，首尾坐标（包括 Z/M）必须相同',
  geometry_limit:'超过单次拓扑检查上限',
  invalid_coordinate:'存在无效坐标',invalid_geojson:'GeoJSON 几何格式或经纬度无效',
}
export function topologyIssue(issue:Issue) {
  const where=issue.coordinate?' · WGS84 '+issue.coordinate.join(', '):''
  return (labels[issue.code]??issue.message)+'（'+issue.path+where+'）'
}
export function editingMessage(error:unknown) {
  const text=error instanceof Error?error.message:String(error)
  const match=/^(\w+) at (\$[^:]*): (.+)$/.exec(text)
  return match?topologyIssue({code:match[1]!,path:match[2]!,message:match[3]!}):text
}
