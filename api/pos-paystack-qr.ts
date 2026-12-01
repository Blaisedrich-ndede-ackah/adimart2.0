import { handlePosPaystackQr, type ApiRequest, type ApiResponse } from '../src/server/posPaystackQr.js';

export default function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  return handlePosPaystackQr(request, response);
}
