import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Plugin } from 'vite'

const NAME = 'DataPilot-Demo.html'
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

// The file refuses every request itself, so a regression shows up as a console error instead of a silent download.
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:" />`

/** Puts the one script, the one stylesheet and the licence texts into index.html, and leaves nothing else to ship. */
function singleFile(): Plugin {
  let sha = ''
  return {
    name: 'datapilot-single-file',
    enforce: 'post',
    // Before Vite edits the page, so a CRLF checkout builds the same bytes as an LF one.
    transformIndexHtml: { order: 'pre', handler: (html) => html.replace(/\r\n/g, '\n') },
    generateBundle: {
      order: 'post', // after Vite has emitted its licence file
      handler(_, bundle) {
        const text = (match: (name: string) => boolean) => {
          const names = Object.keys(bundle).filter(match)
          if (names.length !== 1) this.error(`Expected one file, found: ${names.join(', ') || 'none'}`)
          const file = bundle[names[0]]
          return file.type === 'chunk' ? file.code : String(file.source)
        }
        const js = text((n) => n.endsWith('.js')).replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')
        const css = text((n) => n.endsWith('.css'))
        if (/<\/style/i.test(css)) this.error('The stylesheet would close its own <style> element')
        const licences = [
          'DataPilot. The frontend\'s Horizon design and implementation includes contributions by SnowZucc (https://github.com/SnowZucc).',
          read('../LICENSE'), 'Instrument Sans (embedded font)', read('node_modules/@fontsource-variable/instrument-sans/LICENSE'),
          'Tailwind CSS (compiled styles)', read('node_modules/tailwindcss/LICENSE'), text((n) => n.endsWith('licenses.md')),
        ].join('\n\n').replace(/<\/(script)/gi, '<\\/$1')

        let html = text((n) => n.endsWith('.html'))
        // Replacer functions, because minified code contains `$&` and `$'`.
        const put = (find: RegExp, value: string) => {
          if (html.match(new RegExp(find, 'g'))?.length !== 1) this.error(`index.html must match ${find} exactly once`)
          html = html.replace(find, () => value)
        }
        put(/<meta charset="UTF-8" \/>/, `<meta charset="UTF-8" />\n    ${CSP}`)
        put(/<script type="module"[^>]*\ssrc="[^"]+"[^>]*><\/script>/, `<script type="module">${js}</script>`)
        put(/<link rel="stylesheet"[^>]*>/, `<style>${css}</style>`)
        put(/<div id="root"><\/div>/, `<div id="root"></div>\n    <script type="text/plain" id="licences">${licences}</script>`)
        html = html.replace(/\r\n/g, '\n') // the licence files are CRLF in such a checkout too

        for (const name of Object.keys(bundle)) delete bundle[name]
        this.emitFile({ type: 'asset', fileName: NAME, source: html })
        sha = createHash('sha256').update(html).digest('hex')
      },
    },
    writeBundle({ dir }, bundle) {
      writeFileSync(`${dir}/${NAME}.sha256`, `${sha}  ${NAME}\n`)
      const file = bundle[NAME]
      console.log(`\n${NAME}  ${file.type === 'asset' ? Buffer.byteLength(file.source) : 0} bytes  sha256 ${sha}`)
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), singleFile()],
  // No VITE_ variable reaches this build, so a developer's .env can neither switch it to the real API nor leak a URL.
  envPrefix: 'DATAPILOT_OFFLINE_',
  build: {
    outDir: 'dist-offline',
    assetsInlineLimit: () => true,
    cssCodeSplit: false,
    modulePreload: false,
    license: { fileName: 'licenses.md' },
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
