import { readFileSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join, resolve, extname } from 'node:path'
import { toolRegistry, type ToolDefinition } from './registry'
import { createServer, type Server} from 'node:http'
import { pickSearchTool, webFetchTool } from './web-search'
import { fileTools } from './file-tools'
import { searchTools } from './search-tools'
import { bashTool } from './shell-tools'



export const allTools: ToolDefinition[] = [
  ...fileTools,
  ...searchTools,
  bashTool,
  pickSearchTool(),
  webFetchTool,
];

toolRegistry.register(...allTools)
