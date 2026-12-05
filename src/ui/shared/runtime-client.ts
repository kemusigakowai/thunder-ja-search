import { isObject } from './view-models';

/** 応答の生メッセージを表示せず、背景が返した操作コードだけを保持する。 */
export class RuntimeFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** runtimeの外部値は呼出しごとのdecoderで検証する。 */
export class RuntimeClient {
  async request<T>(
    type: string,
    payload: Readonly<Record<string, unknown>>,
    decode: (value: unknown) => T,
  ): Promise<T> {
    let response: unknown;
    try {
      response = await messenger.runtime.sendMessage({
        version: 1,
        requestId: crypto.randomUUID(),
        type,
        payload,
      });
    } catch {
      throw new RuntimeFailure('background_unavailable');
    }
    if (!isObject(response) || typeof response.ok !== 'boolean') {
      throw new RuntimeFailure('invalid_response');
    }
    if (!response.ok) {
      const error = response.error;
      throw new RuntimeFailure(
        isObject(error) && typeof error.code === 'string' ? error.code : 'invalid_response',
      );
    }
    try {
      return decode(response.value);
    } catch {
      throw new RuntimeFailure('invalid_response');
    }
  }
}
