/// <reference types="vite/client" />
import type { ZhixiaApi } from '../../shared/api'

declare global {
  interface Window {
    zhixia: ZhixiaApi
  }
}

export {}
