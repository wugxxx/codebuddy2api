// 模型元信息。清单本身由 upstream.fetchModelCatalog() 在运行时从 /v3/config 动态拉取，
// 这里不再维护任何静态列表 —— 服务端返回什么就是什么，没有就为空。
export interface ModelInfo {
  id: string;
  name: string;
  credits: string;
  context: number;
  reasoning: boolean;
  multimodal: boolean;
}
