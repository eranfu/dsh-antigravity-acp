import type { Context } from '@deepseek-ai/cordis';
import type { AntigravityPluginConfig } from './settings.js';
export { AGY_PROVIDER_ID } from './session/adapter.js';
export { Config } from './settings.js';
export type { AntigravityHostConfig } from './settings.js';
declare module '@deepseek-ai/cordis' {
    interface Events {
        'loader/volatile-update'(paths: string[][]): void;
    }
}
export declare const name = "llm-antigravity-acp";
export declare const inject: string[];
export declare function apply(ctx: Context, rawConfig?: AntigravityPluginConfig): void;
