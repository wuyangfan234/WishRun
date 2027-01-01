import React from 'react'
import { FilePenLine, FilePlus2, FileText, FolderOpen, Globe, Search, SquareTerminal, Wrench } from 'lucide-react'
import { shortToolName } from '../lib/chat-stream.js'
import { t as translate } from '../lib/i18n/index.js'

// Only give known verbs a friendly caption. Bridges and custom tools keep
// their real names in the detail, in the tooltip and in the run log.
const tools = [
  [['read', 'read_file', 'readfile'], FileText, 'chat.toolRead'],
  [['list_files', 'list_directory', 'ls'], FolderOpen, 'chat.toolList'],
  [['search_files', 'search', 'grep', 'glob', 'file_search'], Search, 'chat.toolSearch'],
  [['write', 'write_file', 'writefile'], FilePlus2, 'chat.toolWrite'],
  [['edit', 'edit_file', 'apply_patch', 'applypatch', 'multiedit'], FilePenLine, 'chat.toolEdit'],
  [['bash', 'shell', 'terminal', 'run_command', 'exec_command', 'execute_command'], SquareTerminal, 'chat.toolRun'],
  [['web_search', 'websearch', 'search_web'], Globe, 'chat.toolWeb'],
  [['web_fetch', 'webfetch', 'fetch_url'], Globe, 'chat.toolFetch'],
]
const byName = new Map(tools.flatMap(([names, Icon, key]) => names.map(name => [name, { Icon, key }])))

function spec(name) {
  return byName.get(shortToolName(name).toLowerCase())
}

export function toolCaption(name) {
  const key = spec(name)?.key
  return key ? translate(key) : shortToolName(name)
}

export function ToolGlyph({ name }) {
  const Icon = spec(name)?.Icon || Wrench
  return <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
}
