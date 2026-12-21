import App from './App'
import { createApi } from './api/config'

// The workspace entry: the API setup lives here so the landing never loads it.
const setup = createApi()
export default function AppRoot() {
  return <App api={setup.api} lab={setup.lab} catalog={setup.catalog} quality={setup.quality} operations={setup.operations} mode={setup.mode} copilot={setup.copilot} />
}
