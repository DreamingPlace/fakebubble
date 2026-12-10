export interface AssetBinding {
  fetch(request: Request): Promise<Response>;
}
