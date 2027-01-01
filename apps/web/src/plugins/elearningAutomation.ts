import { defineAsyncComponent, type App } from 'vue'
import { trainingTemplateKey } from '../multitable/trainingTemplate'

export function installElearningAutomation(app: App) {
  app.provide(trainingTemplateKey, defineAsyncComponent(() => import('../views/ElearningAutomationTemplate.vue')))
}
