/**
 * MO-H1: the language model the matrix talks to. Without it the assistant and the AI routes answer the owner of a sheet
 * no better than anybody else, so a refusal of another organization would prove nothing. It answers from this process:
 * over the loopback address as the deployment's own provider, and in the place of the call to a model that an
 * organization has entered itself.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

/** What the product's own prompts are answered with; the first word found in the prompt decides. */
const REPLIES: ReadonlyArray<readonly [word: string, reply: string]> = [
  ['请只回答 OK', 'OK'],
  ['Classify the user question', 'view_count'],
  ['Classify a question about the current stock-preparation project', 'active_rows'],
  ['Qian procurement brief v1', '按计划核对后续采购进度。'],
  ['You are a formula assistant', '=1+1'],
]
export const MODEL_SAYS = 'answered-by-the-model'

const completion = (request: string) => ({
  model: 's2a-model',
  choices: [{
    finish_reason: 'stop',
    message: { role: 'assistant', content: REPLIES.find(([word]) => request.includes(word))?.[1] ?? MODEL_SAYS },
  }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
})

/** Replaces the one function that opens a connection to an organization's own model. */
export const fakeModelFetch = async (_baseUrl: string, options: RequestInit): Promise<Response> => Response.json(completion(String(options.body)))

export async function startFakeModel(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(completion(body)))
    })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
