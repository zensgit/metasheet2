import { createApp, h, ref } from 'vue'
import StockPreparationBoardAssistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import '../src/styles/tokens.css'
import { qianProjects, qianScope, qianTarget } from './stock-prep-qian-fixtures'

const projectNo = ref<string>(qianProjects.first)

createApp({
  setup() {
    return () => h('main', [
      h('button', {
        type: 'button',
        'data-testid': 'qian-switch-project',
        onClick: () => { projectNo.value = qianProjects.second },
      }, qianProjects.second),
      h(StockPreparationBoardAssistant, {
        projectNo: projectNo.value,
        scope: qianScope,
        target: qianTarget,
      }),
    ])
  },
}).mount('#app')
