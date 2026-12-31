export interface Worker { run(value: number): string }
export interface Context { base: number }
export interface Derived extends Context { child: number }
export const KEY = Symbol()
export function makeKey() { return KEY }
export function execute(value: number) { return String(value) }
export const counter = 1
export type Handler = (input: number, next: () => void) => { valid: boolean; code: number }
export type Named = { listed: boolean }
export function read(result: { success: boolean }) { return result.success }
export function plain(value: Named) { return value.listed }
export function closeStore(store: { close(): void }) { store.close() }
