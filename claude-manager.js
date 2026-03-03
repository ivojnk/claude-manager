const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3456;
const HOME = process.env.HOME || require('os').homedir();
const CONFIG_PATH = path.join(HOME, '.claude-manager-config.json');

// Discover project folders by scanning for directories that contain CLAUDE.md or .claude/
function discoverFolders() {
  const found = [];
  const searchPaths = [
    path.join(HOME, 'Repo'),
    path.join(HOME, 'Projects'),
    path.join(HOME, 'Documents/GitHub'),
    path.join(HOME, 'Developer'),
    path.join(HOME, 'Code'),
    path.join(HOME, 'src'),
  ];
  for (const base of searchPaths) {
    try {
      if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) continue;
      const entries = fs.readdirSync(base);
      for (const entry of entries) {
        const fullPath = path.join(base, entry);
        try {
          if (!fs.statSync(fullPath).isDirectory()) continue;
          // Include if it has a CLAUDE.md, .claude/ dir, or .git/
          const hasClaude = fs.existsSync(path.join(fullPath, 'CLAUDE.md'));
          const hasClaudeDir = fs.existsSync(path.join(fullPath, '.claude'));
          const hasGit = fs.existsSync(path.join(fullPath, '.git'));
          if (hasClaude || hasClaudeDir || hasGit) {
            found.push(fullPath);
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  return found;
}

// Build FILES list dynamically from tracked folders
function getTrackedFolders() {
  const config = loadConfig();
  return config.folders || discoverFolders();
}

function buildFiles() {
  const folders = getTrackedFolders();
  // Always include global files
  const files = [
    { id: 'home', filePath: path.join(HOME, 'CLAUDE.md'), label: '~/CLAUDE.md', scope: 'Global, applies to everything' },
    { id: 'dotclaude', filePath: path.join(HOME, '.claude/CLAUDE.md'), label: '~/.claude/CLAUDE.md', scope: 'Claude config dir' },
  ];
  // Add a file entry for each tracked folder
  for (const folder of folders) {
    const rel = folder.startsWith(HOME) ? folder.slice(HOME.length + 1) : folder;
    const name = path.basename(folder);
    const id = 'folder-' + rel.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
    files.push({
      id,
      filePath: path.join(folder, 'CLAUDE.md'),
      label: rel + '/CLAUDE.md',
      scope: name + ' project',
      folderPath: folder,
    });
  }
  return files;
}

// Build REPOS list for client-side budget calculation
function buildRepos() {
  const folders = getTrackedFolders();
  const files = buildFiles();
  return folders.map(folder => {
    const rel = folder.startsWith(HOME) ? folder.slice(HOME.length + 1) : folder;
    const fileEntry = files.find(f => f.folderPath === folder);
    // Find parent dir for custom skills
    const parentDir = path.dirname(folder);
    const customLoc = 'custom-' + path.basename(parentDir);
    return {
      label: rel,
      path: folder,
      fileIds: ['home', 'dotclaude', fileEntry ? fileEntry.id : null].filter(Boolean),
      customLocs: [customLoc],
    };
  });
}

// Read plugin scoping from installed_plugins.json
function getPluginScopes() {
  const scopeMap = {}; // plugin name -> { scope, projectPath }
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(HOME, '.claude/plugins/installed_plugins.json'), 'utf8'));
    for (const [key, entries] of Object.entries(reg.plugins || {})) {
      for (const entry of entries) {
        // Extract plugin dir name from installPath
        const parts = entry.installPath.split('/');
        const pluginName = parts[parts.length - 2]; // e.g. "axiom", "superpowers"
        scopeMap[pluginName] = {
          scope: entry.scope, // "user" or "project"
          projectPath: entry.projectPath || null,
        };
      }
    }
  } catch (e) {}
  return scopeMap;
}

// Scan skills, agents, commands from disk
function scanSkills() {
  const pluginBase = path.join(HOME, '.claude/plugins/cache');
  const pluginScopes = getPluginScopes();
  const items = [];

  // Scan plugin skills and commands
  try {
    const orgs = fs.readdirSync(pluginBase);
    for (const org of orgs) {
      const orgPath = path.join(pluginBase, org);
      if (!fs.statSync(orgPath).isDirectory()) continue;
      const plugins = fs.readdirSync(orgPath);
      for (const plugin of plugins) {
        const pluginPath = path.join(orgPath, plugin);
        if (!fs.statSync(pluginPath).isDirectory()) continue;
        // Find latest version
        const versions = fs.readdirSync(pluginPath).filter(v => {
          return fs.statSync(path.join(pluginPath, v)).isDirectory();
        });
        if (!versions.length) continue;
        versions.sort();
        const ver = versions[versions.length - 1];
        const verPath = path.join(pluginPath, ver);

        // Plugin scope info
        const pScope = pluginScopes[plugin] || { scope: 'user', projectPath: null };

        // Skills
        const skillsDir = path.join(verPath, 'skills');
        if (fs.existsSync(skillsDir)) {
          const skills = fs.readdirSync(skillsDir);
          for (const sk of skills) {
            const skillMd = path.join(skillsDir, sk, 'SKILL.md');
            if (fs.existsSync(skillMd)) {
              const content = fs.readFileSync(skillMd, 'utf8');
              const size = Buffer.byteLength(content);
              const tokens = Math.ceil(size / 4);
              const lines = content.split('\n').length;
              // Extract description from frontmatter
              const descMatch = content.match(/description:\s*(.+)/);
              const desc = descMatch ? descMatch[1].replace(/^["']|["']$/g, '').substring(0, 150) : '';
              // descTokens = always-loaded cost (name + description line only)
              const descText = sk + ': ' + desc;
              const descTokens = Math.ceil(Buffer.byteLength(descText) / 4);
              items.push({
                type: 'skill', name: sk, plugin: plugin,
                filePath: skillMd, desc, tokens, descTokens, lines, size,
                location: 'plugin-' + plugin,
                pluginScope: pScope.scope,
                pluginProjectPath: pScope.projectPath,
              });
            }
          }
        }

        // Agents inside plugins
        const pluginAgentsDir = path.join(verPath, 'agents');
        if (fs.existsSync(pluginAgentsDir)) {
          try {
            const pAgents = fs.readdirSync(pluginAgentsDir);
            for (const pa of pAgents) {
              if (!pa.endsWith('.md')) continue;
              const paPath = path.join(pluginAgentsDir, pa);
              const content = fs.readFileSync(paPath, 'utf8');
              const size = Buffer.byteLength(content);
              const tokens = Math.ceil(size / 4);
              const descMatch = content.match(/description:\s*(.+)/);
              const desc = descMatch ? descMatch[1].replace(/^["']|["']$/g, '').substring(0, 150) : '';
              const agentName = pa.replace('.md', '');
              const descText = agentName + ': ' + desc;
              const descTokens = Math.ceil(Buffer.byteLength(descText) / 4);
              items.push({
                type: 'agent', name: agentName, plugin: plugin,
                filePath: paPath, desc, tokens, descTokens, lines: content.split('\n').length, size,
                location: 'plugin-' + plugin,
                pluginScope: pScope.scope,
                pluginProjectPath: pScope.projectPath,
              });
            }
          } catch (e) {}
        }

        // Commands (can be .md files directly or subdirs with COMMAND.md)
        const cmdsDir = path.join(verPath, 'commands');
        if (fs.existsSync(cmdsDir)) {
          const cmds = fs.readdirSync(cmdsDir);
          for (const cmd of cmds) {
            const cmdPath = path.join(cmdsDir, cmd);
            let cmdFile = null;
            if (cmd.endsWith('.md')) {
              cmdFile = cmdPath;
            } else if (fs.statSync(cmdPath).isDirectory()) {
              const inner = path.join(cmdPath, 'COMMAND.md');
              if (fs.existsSync(inner)) cmdFile = inner;
            }
            if (cmdFile) {
              const content = fs.readFileSync(cmdFile, 'utf8');
              const size = Buffer.byteLength(content);
              const tokens = Math.ceil(size / 4);
              const descMatch = content.match(/description:\s*(.+)/);
              const desc = descMatch ? descMatch[1].replace(/^["']|["']$/g, '').substring(0, 150) : '';
              const cmdName = cmd.replace('.md', '');
              const descText = '/' + cmdName + ': ' + desc;
              const descTokens = Math.ceil(Buffer.byteLength(descText) / 4);
              items.push({
                type: 'command', name: '/' + cmdName, plugin: plugin,
                filePath: cmdFile, desc, tokens, descTokens, lines: content.split('\n').length, size,
                location: 'plugin-' + plugin,
                pluginScope: pScope.scope,
                pluginProjectPath: pScope.projectPath,
              });
            }
          }
        }
      }
    }
  } catch (e) {}

  // Agents
  const agentsDir = path.join(HOME, '.claude/agents');
  try {
    const agents = fs.readdirSync(agentsDir);
    for (const agent of agents) {
      if (!agent.endsWith('.md')) continue;
      const agentPath = path.join(agentsDir, agent);
      const content = fs.readFileSync(agentPath, 'utf8');
      const size = Buffer.byteLength(content);
      const tokens = Math.ceil(size / 4);
      const descMatch = content.match(/description:\s*(.+)/);
      const desc = descMatch ? descMatch[1].replace(/^["']|["']$/g, '').substring(0, 150) : '';
      const agentName = agent.replace('.md', '');
      const descText = agentName + ': ' + desc;
      const descTokens = Math.ceil(Buffer.byteLength(descText) / 4);
      items.push({
        type: 'agent', name: agentName, plugin: null,
        filePath: agentPath, desc, tokens, descTokens, lines: content.split('\n').length, size,
        location: 'agents',
      });
    }
  } catch (e) {}

  // Custom project skills: scan .claude/skills/ in each tracked folder and its parent
  const folders = getTrackedFolders();
  const customDirSet = new Set();
  for (const folder of folders) {
    customDirSet.add(path.join(folder, '.claude/skills'));
    customDirSet.add(path.join(path.dirname(folder), '.claude/skills'));
  }
  const customDirs = [...customDirSet];
  for (const dir of customDirs) {
    try {
      const skills = fs.readdirSync(dir);
      for (const sk of skills) {
        const skillMd = path.join(dir, sk, 'SKILL.md');
        if (fs.existsSync(skillMd)) {
          const content = fs.readFileSync(skillMd, 'utf8');
          const size = Buffer.byteLength(content);
          const tokens = Math.ceil(size / 4);
          const descMatch = content.match(/description:\s*(.+)/);
          const desc = descMatch ? descMatch[1].replace(/^["']|["']$/g, '').substring(0, 150) : '';
          const descText = sk + ': ' + desc;
          const descTokens = Math.ceil(Buffer.byteLength(descText) / 4);
          items.push({
            type: 'skill', name: sk, plugin: null,
            filePath: skillMd, desc, tokens, descTokens, lines: content.split('\n').length, size,
            location: 'custom-' + path.basename(path.dirname(path.dirname(dir))),
          });
        }
      }
    } catch (e) {}
  }

  // Group by location
  const groups = {};
  for (const item of items) {
    if (!groups[item.location]) groups[item.location] = { items: [], totalTokens: 0, totalDescTokens: 0 };
    groups[item.location].items.push(item);
    groups[item.location].totalTokens += item.tokens;
    groups[item.location].totalDescTokens += (item.descTokens || 0);
  }

  return {
    items, groups,
    totalTokens: items.reduce((s, i) => s + i.tokens, 0),
    totalDescTokens: items.reduce((s, i) => s + (i.descTokens || 0), 0),
  };
}

// Scan MCP servers from plugin .mcp.json files and project .mcp.json files
function scanMcpServers() {
  const pluginBase = path.join(HOME, '.claude/plugins/cache');
  const pluginScopes = getPluginScopes();
  const servers = [];

  // Scan plugin .mcp.json files
  try {
    const orgs = fs.readdirSync(pluginBase);
    for (const org of orgs) {
      const orgPath = path.join(pluginBase, org);
      if (!fs.statSync(orgPath).isDirectory()) continue;
      const plugins = fs.readdirSync(orgPath);
      for (const plugin of plugins) {
        const pluginPath = path.join(orgPath, plugin);
        if (!fs.statSync(pluginPath).isDirectory()) continue;
        const versions = fs.readdirSync(pluginPath).filter(v => {
          return fs.statSync(path.join(pluginPath, v)).isDirectory();
        });
        if (!versions.length) continue;
        versions.sort();
        const ver = versions[versions.length - 1];
        const verPath = path.join(pluginPath, ver);
        const mcpFile = path.join(verPath, '.mcp.json');
        if (!fs.existsSync(mcpFile)) continue;
        try {
          const mcpConfig = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
          const mcpServers = mcpConfig.mcpServers || {};
          const pScope = pluginScopes[plugin] || { scope: 'user', projectPath: null };
          for (const [name, config] of Object.entries(mcpServers)) {
            // Count tools from claude-code.json manifest if available
            let toolCount = 0;
            const manifest = path.join(verPath, 'claude-code.json');
            if (fs.existsSync(manifest)) {
              try {
                const mf = JSON.parse(fs.readFileSync(manifest, 'utf8'));
                // Some manifests list MCP tools
                if (mf.mcpServers && mf.mcpServers[name] && mf.mcpServers[name].tools) {
                  toolCount = mf.mcpServers[name].tools.length;
                }
              } catch (e) {}
            }
            // Estimate: ~200 tokens per tool definition (JSON schema), minimum 1 tool
            if (toolCount === 0) toolCount = 3; // conservative default
            const estimatedTokens = toolCount * 200;
            servers.push({
              name, plugin, type: config.type || 'stdio',
              toolCount, estimatedTokens,
              pluginScope: pScope.scope,
              pluginProjectPath: pScope.projectPath,
              location: 'plugin-' + plugin,
              source: 'plugin',
            });
          }
        } catch (e) {}
      }
    }
  } catch (e) {}

  // Scan project-level .mcp.json files in tracked folders
  const folders = getTrackedFolders();
  for (const folder of folders) {
    const mcpFile = path.join(folder, '.mcp.json');
    if (!fs.existsSync(mcpFile)) continue;
    try {
      const mcpConfig = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
      const mcpServers = mcpConfig.mcpServers || {};
      for (const [name, config] of Object.entries(mcpServers)) {
        const toolCount = 3; // default estimate for project MCP servers
        const estimatedTokens = toolCount * 200;
        servers.push({
          name, plugin: null, type: config.type || 'stdio',
          toolCount, estimatedTokens,
          pluginScope: 'project',
          pluginProjectPath: folder,
          location: 'project-mcp',
          source: 'project',
        });
      }
    } catch (e) {}
  }

  return servers;
}

// Parse a CLAUDE.md into sections by ## headers
function parseSections(content) {
  if (!content || !content.trim()) return [{ name: '(empty file)', content: '', tokens: 0, lines: 0 }];

  const rawLines = content.split('\n');
  const sections = [];
  let current = { name: '_preamble', contentLines: [] };

  for (const line of rawLines) {
    if (line.startsWith('## ')) {
      if (current.contentLines.length > 0 || current.name !== '_preamble') {
        sections.push(current);
      }
      current = { name: line.replace(/^## /, ''), contentLines: [line] };
    } else {
      current.contentLines.push(line);
    }
  }
  sections.push(current);

  return sections.map(s => {
    const text = s.contentLines.join('\n');
    return {
      name: s.name,
      content: text,
      tokens: Math.ceil(text.length / 4),
      lines: s.contentLines.length,
    };
  });
}

// Load config (stores disabled sections and archived section content)
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return { disabled: {}, archive: {} };
  }
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

// Read all files and return structured data
function getFilesData() {
  const config = loadConfig();
  const FILES = buildFiles();
  return FILES.map(f => {
    let content = '';
    let exists = false;
    try {
      content = fs.readFileSync(f.filePath, 'utf8');
      exists = true;
    } catch {}

    const sections = parseSections(content);

    // Merge archived (disabled) sections back for display
    const archivedSections = config.archive[f.id] || {};
    const disabledNames = config.disabled[f.id] || [];

    // Build full section list: active from file + archived disabled ones
    const allSections = [...sections];
    for (const [name, archived] of Object.entries(archivedSections)) {
      if (!allSections.find(s => s.name === name)) {
        allSections.push({
          name,
          content: archived.content,
          tokens: archived.tokens,
          lines: archived.lines,
        });
      }
    }

    return {
      id: f.id,
      label: f.label,
      filePath: f.filePath,
      scope: f.scope,
      exists,
      totalTokens: sections.reduce((s, sec) => s + sec.tokens, 0),
      totalLines: sections.reduce((s, sec) => s + sec.lines, 0),
      sections: allSections.map(s => ({
        name: s.name,
        tokens: s.tokens,
        lines: s.lines,
        enabled: !disabledNames.includes(s.name),
        preview: s.content.split('\n').slice(0, 3).join(' ').substring(0, 120),
      })),
    };
  });
}

// Apply: rewrite a file with only enabled sections
function applyFile(fileId, enabledSections) {
  const config = loadConfig();
  const fileDef = buildFiles().find(f => f.id === fileId);
  if (!fileDef) return { error: 'File not found' };

  // Read current file + archived sections
  let content = '';
  try { content = fs.readFileSync(fileDef.filePath, 'utf8'); } catch {}

  const currentSections = parseSections(content);
  const archived = config.archive[fileId] || {};

  // Build full section map
  const allSections = {};
  for (const s of currentSections) allSections[s.name] = s;
  for (const [name, s] of Object.entries(archived)) {
    if (!allSections[name]) allSections[name] = s;
  }

  // Update archive: save content of sections being disabled
  if (!config.archive[fileId]) config.archive[fileId] = {};
  if (!config.disabled[fileId]) config.disabled[fileId] = [];

  const newDisabled = [];
  for (const [name, section] of Object.entries(allSections)) {
    if (!enabledSections.includes(name)) {
      // Disabled: archive it
      config.archive[fileId][name] = {
        content: section.content,
        tokens: section.tokens,
        lines: section.lines,
      };
      newDisabled.push(name);
    } else {
      // Enabled: remove from archive if it was there
      delete config.archive[fileId][name];
    }
  }
  config.disabled[fileId] = newDisabled;

  // Rebuild file with only enabled sections (preserve order)
  const allNames = Object.keys(allSections);
  const orderedEnabled = allNames.filter(n => enabledSections.includes(n));
  const newContent = orderedEnabled.map(n => allSections[n].content).join('\n');

  // Write file
  fs.writeFileSync(fileDef.filePath, newContent);
  saveConfig(config);

  return { ok: true, path: fileDef.filePath, sections: orderedEnabled.length, disabled: newDisabled.length };
}

// HTML UI
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Claude Manager</title>
<style>
  :root {
    --bg: #0a0a0a; --surface: #141414; --border: #222; --border-light: #333;
    --text: #e0e0e0; --text-dim: #888; --text-muted: #555;
    --accent: #58a6ff; --green: #68d391; --yellow: #f6e05e;
    --orange: #f6ad55; --red: #fc8181; --purple: #b794f4;
  }

  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'SF Pro', system-ui, sans-serif;
    background: var(--bg); color: var(--text); min-height: 100vh; padding-bottom: 40px;
  }

  .header {
    padding: 20px 32px 16px; border-bottom: 1px solid var(--border);
    position: sticky; top: 0; background: var(--bg); z-index: 100;
    max-width: 960px; margin: 0 auto;
  }
  .header-top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .header h1 { font-size: 20px; font-weight: 600; color: #fff; }
  .header h1 span { color: var(--accent); }
  .header-badge { font-size: 11px; color: var(--text-muted); background: var(--surface); padding: 3px 10px; border-radius: 10px; border: 1px solid var(--border); }

  .repo-budgets { display: flex; flex-direction: column; gap: 6px; }
  .repo-budget-row { display: flex; align-items: center; gap: 10px; }
  .repo-budget-label { font-size: 12px; color: var(--text-dim); min-width: 200px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .repo-budget-track { flex: 1; height: 5px; background: #1a1a1a; border-radius: 3px; overflow: hidden; min-width: 60px; position: relative; }
  .repo-budget-fill { height: 100%; border-radius: 3px; transition: width 0.3s; position: absolute; top: 0; left: 0; }
  .repo-budget-fill-base { z-index: 1; }
  .repo-budget-tokens { font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; min-width: 55px; text-align: right; white-space: nowrap; }
  .repo-budget-pct { font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; min-width: 40px; text-align: right; white-space: nowrap; }
  .repo-budget-potential { font-size: 10px; color: var(--text-muted); font-variant-numeric: tabular-nums; min-width: 45px; text-align: right; white-space: nowrap; opacity: 0.6; }

  .content { max-width: 960px; margin: 0 auto; padding: 16px 32px; }

  /* Tree nodes */
  .tree-node { position: relative; }
  .tree-node.hidden { display: none; }

  /* Reddit-style threading lines */
  .tree-line {
    position: absolute; top: 0; bottom: 0;
    width: 2px; background: #222; border-radius: 1px;
    z-index: 0; cursor: pointer;
    transition: background 0.15s;
  }
  .tree-line:hover { background: var(--accent); }

  .node-row {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 12px; cursor: pointer; user-select: none;
    transition: background 0.12s; position: relative; z-index: 1;
  }
  .node-row:hover { background: #141414; }

  .node-chevron {
    font-size: 9px; color: var(--text-muted); width: 14px; text-align: center;
    transition: transform 0.2s; flex-shrink: 0;
  }
  .tree-node.collapsed > .node-row > .node-chevron { transform: rotate(-90deg); }
  .node-chevron.empty { visibility: hidden; }

  .node-icon { font-size: 14px; flex-shrink: 0; width: 18px; text-align: center; }
  .node-label { font-size: 14px; color: #aaa; font-weight: 500; }
  .tree-node.has-items > .node-row > .node-label { color: #ddd; font-weight: 600; }

  .node-badge {
    font-size: 9px; padding: 2px 7px; border-radius: 4px; font-weight: 600;
    flex-shrink: 0; text-transform: uppercase; letter-spacing: 0.3px;
  }
  .badge-claudemd { background: #2d1b69; color: #b794f4; }
  .badge-skills { background: #1a2a1a; color: var(--green); }
  .badge-mixed { background: #1a1a2a; color: var(--accent); }

  .node-scope {
    font-size: 10px; color: var(--text-muted); font-style: italic;
    white-space: nowrap; flex-shrink: 0;
  }
  .node-scope.scope-global { color: #556; }
  .node-scope.scope-project { color: var(--orange); }

  .node-spacer { flex: 1; }

  .node-impact {
    display: flex; align-items: center; gap: 8px; flex-shrink: 0;
  }
  .node-impact-bar { width: 60px; height: 4px; background: #1a1a1a; border-radius: 2px; overflow: hidden; }
  .node-impact-fill { height: 100%; border-radius: 2px; }
  .node-impact-text { font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; min-width: 55px; text-align: right; }
  .node-impact-pct { font-size: 10px; color: var(--text-muted); font-variant-numeric: tabular-nums; min-width: 42px; text-align: right; }
  .node-impact-potential { font-size: 9px; color: var(--text-muted); font-variant-numeric: tabular-nums; min-width: 40px; text-align: right; opacity: 0.5; }

  /* Node body: items inside a node */
  .node-body { padding: 0 12px 8px; }
  .tree-node.collapsed > .node-body { display: none; }

  /* CLAUDE.md card inside a node */
  .file-card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 8px; margin: 4px 0 8px; overflow: hidden;
  }
  .file-card-header {
    display: flex; align-items: center; gap: 10px;
    padding: 10px 14px; cursor: pointer; user-select: none;
    font-size: 13px; color: var(--text-dim);
  }
  .file-card-header:hover { background: #1a1a1a; }
  .file-card-chevron { font-size: 9px; color: var(--text-muted); transition: transform 0.2s; }
  .file-card.collapsed .file-card-chevron { transform: rotate(-90deg); }
  .file-card-label { flex: 1; font-weight: 500; }
  .file-card-scope { font-size: 10px; color: var(--text-muted); }
  .file-card-tokens { font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; }

  .file-body { padding: 0 14px 10px; }
  .file-card.collapsed .file-body { display: none; }
  .file-path { font-size: 10px; color: var(--text-muted); font-family: 'SF Mono', monospace; margin-bottom: 10px; }

  /* Section rows */
  .section-row {
    display: flex; align-items: center; gap: 10px;
    padding: 7px 0; border-bottom: 1px solid #1a1a1a;
  }
  .section-row:last-of-type { border-bottom: none; }

  .sec-toggle {
    width: 32px; height: 18px; border-radius: 9px;
    background: #333; cursor: pointer; position: relative;
    transition: background 0.2s; flex-shrink: 0;
  }
  .sec-toggle::after {
    content: ''; position: absolute; top: 2px; left: 2px;
    width: 14px; height: 14px; border-radius: 50%;
    background: #666; transition: transform 0.2s, background 0.2s;
  }
  .sec-toggle.on { background: rgba(104,211,145,0.3); }
  .sec-toggle.on::after { transform: translateX(14px); background: var(--green); }

  .sec-info { flex: 1; min-width: 0; }
  .sec-name { font-size: 12px; font-weight: 500; color: var(--text); }
  .sec-name.off { color: var(--text-muted); text-decoration: line-through; }
  .sec-preview { font-size: 10px; color: var(--text-muted); margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sec-tokens { font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; flex-shrink: 0; }

  .apply-row {
    display: flex; align-items: center; justify-content: space-between;
    margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border);
  }
  .apply-status { font-size: 11px; color: var(--text-muted); }
  .apply-status.has-changes { color: var(--orange); }
  .apply-btn {
    font-size: 11px; font-weight: 500; padding: 5px 14px; border-radius: 5px;
    border: none; cursor: pointer; transition: all 0.15s;
    background: var(--accent); color: #fff;
  }
  .apply-btn:hover { filter: brightness(1.15); }
  .apply-btn:disabled { opacity: 0.3; cursor: default; filter: none; }
  .apply-btn.success { background: var(--green); }
  .apply-btn.error { background: var(--red); }
  .restore-btn {
    font-size: 10px; padding: 3px 8px; border-radius: 4px;
    border: 1px solid rgba(88,166,255,0.2); background: rgba(88,166,255,0.06);
    color: var(--accent); cursor: pointer; margin-left: 6px;
  }
  .restore-btn:hover { background: rgba(88,166,255,0.12); }
  .preamble-note { font-size: 10px; color: var(--text-muted); font-style: italic; padding: 3px 0; }
  .empty-file { font-size: 11px; color: var(--text-muted); padding: 6px 0; }

  /* Folder management */
  .folders-section {
    margin-top: 32px; padding-top: 20px; border-top: 1px solid var(--border);
  }
  .folders-title { font-size: 13px; font-weight: 600; color: var(--text-dim); margin-bottom: 12px; }
  .folder-list { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; }
  .folder-item {
    display: flex; align-items: center; gap: 8px; padding: 6px 10px;
    background: var(--surface); border-radius: 6px; font-size: 12px;
  }
  .folder-item-path { flex: 1; color: var(--text-dim); font-family: 'SF Mono', monospace; font-size: 11px; }
  .folder-remove {
    font-size: 10px; color: var(--text-muted); cursor: pointer; padding: 2px 6px;
    border-radius: 3px; border: 1px solid transparent;
  }
  .folder-remove:hover { color: var(--red); border-color: rgba(252,129,129,0.2); background: rgba(252,129,129,0.06); }
  .folder-add-row { display: flex; gap: 8px; }
  .folder-add-input {
    flex: 1; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); font-size: 12px;
    font-family: 'SF Mono', monospace; outline: none;
  }
  .folder-add-input:focus { border-color: var(--accent); }
  .folder-add-input::placeholder { color: var(--text-muted); }
  .folder-add-btn {
    padding: 6px 14px; border-radius: 6px; border: none;
    background: var(--accent); color: #fff; font-size: 11px; font-weight: 500;
    cursor: pointer;
  }
  .folder-add-btn:hover { filter: brightness(1.15); }
  .folder-add-error { font-size: 11px; color: var(--red); margin-top: 6px; }

  /* Skill rows inside node body */
  .skill-row {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 6px 0; border-bottom: 1px solid #111;
  }
  .skill-row:last-child { border-bottom: none; }
  .skill-type-badge {
    font-size: 8px; padding: 1px 5px; border-radius: 3px;
    font-weight: 600; text-transform: uppercase; flex-shrink: 0; margin-top: 3px;
  }
  .badge-skill { background: #1a2a1a; color: var(--green); }
  .badge-command { background: #2a1a2a; color: var(--purple); }
  .badge-agent { background: #2a2a1a; color: var(--yellow); }
  .badge-mcp { background: #1a1a2a; color: var(--accent); }
  .skill-info { flex: 1; min-width: 0; }
  .skill-name { font-size: 12px; font-weight: 500; color: var(--text); }
  .skill-desc { font-size: 10px; color: var(--text-muted); margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .skill-tokens { font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; flex-shrink: 0; margin-top: 2px; }

  @media (max-width: 700px) {
    .header, .content { padding-left: 16px; padding-right: 16px; }
  }
</style>
</head>
<body>

<div class="header">
  <div class="header-top">
    <h1><span>Claude</span> Manager</h1>
    <span class="header-badge" id="headerBadge"></span>
  </div>
  <div class="repo-budgets" id="repoBudgets"></div>
</div>

<div class="content">
  <div id="content">
    <div style="text-align:center;padding:60px;color:var(--text-muted)">Loading...</div>
  </div>
  <div class="folders-section">
    <div class="folders-title">Tracked Folders</div>
    <div class="folder-list" id="folderList"></div>
    <div class="folder-add-row">
      <input class="folder-add-input" id="folderInput" placeholder="~/path/to/project" />
      <button class="folder-add-btn" id="folderAddBtn">Add</button>
    </div>
    <div class="folder-add-error" id="folderError"></div>
  </div>
</div>

<script>
const BUDGET = 200000;
let filesData = [];
let skillsData = { items: [], groups: {}, totalTokens: 0, totalDescTokens: 0 };
let mcpData = [];
let pendingChanges = {};
let collapsedNodes = JSON.parse(localStorage.getItem('cm-collapsed') || '{}');

let REPOS = [];
let foldersData = [];

function saveCollapsed() { localStorage.setItem('cm-collapsed', JSON.stringify(collapsedNodes)); }

async function loadData() {
  const [fRes, sRes, rRes, folRes, mRes] = await Promise.all([
    fetch('/api/files'), fetch('/api/skills'), fetch('/api/repos'), fetch('/api/folders'), fetch('/api/mcp'),
  ]);
  filesData = await fRes.json();
  skillsData = await sRes.json();
  REPOS = await rRes.json();
  foldersData = await folRes.json();
  mcpData = await mRes.json();
  pendingChanges = {};
  render();
}

function barColor(pct) {
  if (pct < 1) return 'var(--green)';
  if (pct < 3) return 'var(--yellow)';
  if (pct < 5) return 'var(--orange)';
  return 'var(--red)';
}
function fmt(n) { return n.toLocaleString(); }
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

function effTokens(file) {
  return file.sections.reduce((sum, s) => {
    const p = pendingChanges[file.id];
    const en = p && p[s.name] !== undefined ? p[s.name] : s.enabled;
    return sum + (en ? s.tokens : 0);
  }, 0);
}
function hasPending(fid) {
  const p = pendingChanges[fid];
  if (!p) return false;
  const f = filesData.find(x => x.id === fid);
  return f.sections.some(s => p[s.name] !== undefined && p[s.name] !== s.enabled);
}

function buildTree() {
  const nodes = [];

  // Build lookup: skill location -> items
  const skillsByLoc = {};
  for (const it of skillsData.items) {
    if (!skillsByLoc[it.location]) skillsByLoc[it.location] = [];
    skillsByLoc[it.location].push(it);
  }

  function addNode(id, label, depth, icon, items, scope) {
    const tokens = items.reduce((s, i) => {
      if (i._type === 'file') return s + effTokens(i._data);
      return s + (i.descTokens || i.tokens);
    }, 0);
    const fullTokens = items.reduce((s, i) => {
      if (i._type === 'file') return s + effTokens(i._data);
      return s + i.tokens;
    }, 0);
    nodes.push({ id, label, depth, icon, items, tokens, fullTokens, scope: scope || null });
    return nodes[nodes.length - 1];
  }

  function fileItem(fid) {
    const f = filesData.find(x => x.id === fid);
    return f ? [Object.assign({ _type: 'file', _data: f })] : [];
  }
  function skillItems(loc) {
    return (skillsByLoc[loc] || []).map(s => Object.assign({ _type: 'skill' }, s));
  }

  // ---- HOME ----
  addNode('home', '~/', 0, '~', fileItem('home'));

  // ---- .claude/ ----
  addNode('dotclaude', '.claude/', 1, '\\u{1F4C1}', fileItem('dotclaude'));

  // agents
  const agentItems = skillItems('agents');
  if (agentItems.length) addNode('agents', 'agents/', 2, '\\u{1F4C1}', agentItems, 'loads in all repos');

  // MCP servers (always loaded)
  if (mcpData.length) {
    const globalMcp = mcpData.filter(m => m.pluginScope === 'user');
    if (globalMcp.length) {
      const mcpItems = globalMcp.map(m => ({
        type: 'mcp', name: m.name, plugin: m.plugin,
        tokens: m.estimatedTokens, descTokens: m.estimatedTokens,
        desc: m.type + ' server, ~' + m.toolCount + ' tools (always loaded)',
      }));
      addNode('mcp-global', 'MCP servers/', 2, '\\u{1F50C}', mcpItems, 'always loaded, all repos');
    }
  }

  // Separate global plugins from project-scoped ones
  const globalPluginLocs = [];
  const projectPlugins = {}; // repoPath -> [loc, ...]
  const pluginLocs = [...new Set(skillsData.items.filter(s => s.location.startsWith('plugin-')).map(s => s.location))];
  for (const loc of pluginLocs) {
    const sample = skillsData.items.find(s => s.location === loc);
    if (sample && sample.pluginScope === 'project' && sample.pluginProjectPath) {
      if (!projectPlugins[sample.pluginProjectPath]) projectPlugins[sample.pluginProjectPath] = [];
      projectPlugins[sample.pluginProjectPath].push(loc);
    } else {
      globalPluginLocs.push(loc);
    }
  }
  globalPluginLocs.sort();

  // Global plugins under .claude/plugins/
  if (globalPluginLocs.length) {
    addNode('plugins', 'plugins/', 2, '\\u{1F4C1}', [], 'loads in all repos');
    for (const loc of globalPluginLocs) {
      const pName = loc.replace('plugin-', '');
      addNode(loc, pName + '/', 3, '\\u{1F4E6}', skillItems(loc), 'all repos');
    }
  }

  // ---- Dynamic folder groups from tracked folders ----
  // Group folders by parent directory
  const foldersByParent = {};
  for (const f of foldersData) {
    const parts = f.label.replace(/^~\\//, '').split('/');
    const parentKey = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    if (!foldersByParent[parentKey]) foldersByParent[parentKey] = [];
    foldersByParent[parentKey].push(f);
  }

  // Track which custom skill locations we've rendered
  const renderedCustomLocs = new Set();

  for (const [parentKey, folders] of Object.entries(foldersByParent).sort()) {
    // Parent folder node
    const parentLabel = parentKey ? parentKey + '/' : 'Projects/';
    addNode('parent-' + parentKey, parentLabel, 1, '\\u{1F4C1}', []);

    for (const folder of folders) {
      const name = folder.label.split('/').pop();
      // Find the file entry for this folder
      const fileEntry = filesData.find(f => f.filePath && f.filePath.startsWith(folder.path + '/'));
      const items = fileEntry ? [Object.assign({ _type: 'file', _data: fileEntry })] : [];
      addNode('folder-' + folder.path, name + '/', 2, '\\u{1F4E6}', items);

      // Project-scoped plugins under this folder
      const projPlugins = projectPlugins[folder.path] || [];
      for (const loc of projPlugins) {
        const pName = loc.replace('plugin-', '');
        addNode(loc, pName + '/', 3, '\\u{1F4E6}', skillItems(loc), name + ' only');
      }

      // Project-scoped MCP servers
      const projMcp = mcpData.filter(m => m.pluginScope === 'project' && m.pluginProjectPath === folder.path);
      if (projMcp.length) {
        const mcpItems = projMcp.map(m => ({
          type: 'mcp', name: m.name, plugin: m.plugin,
          tokens: m.estimatedTokens, descTokens: m.estimatedTokens,
          desc: m.type + ' server, ~' + m.toolCount + ' tools (always loaded)',
        }));
        addNode('mcp-' + folder.path, 'MCP servers/', 3, '\\u{1F50C}', mcpItems, name + ' only');
      }
    }

    // Custom skills from this parent dir's .claude/skills/
    const customLoc = 'custom-' + parentKey.split('/').pop();
    const customItems = skillItems(customLoc);
    if (customItems.length && !renderedCustomLocs.has(customLoc)) {
      renderedCustomLocs.add(customLoc);
      const scopeNames = folders.map(f => f.label.split('/').pop()).join(' + ');
      addNode('custom-' + parentKey, '.claude/skills/', 2, '\\u{1F4C1}', customItems, scopeNames);
    }
  }

  return nodes;
}

function isVisible(nodes, idx) {
  let d = nodes[idx].depth;
  for (let i = idx - 1; i >= 0 && d > 0; i--) {
    if (nodes[i].depth === d - 1) {
      if (collapsedNodes[nodes[i].id]) return false;
      d = nodes[i].depth;
    }
  }
  return true;
}

function renderFileCard(file) {
  const hasChanges = hasPending(file.id);
  const ft = effTokens(file);
  const hasToggles = file.exists && !(file.sections.length === 1 && file.sections[0].name === '(empty file)');
  let h = '';
  h += '<div class="file-card' + (hasToggles ? ' collapsed' : '') + '" data-fcard="' + esc(file.id) + '">';
  h += '<div class="file-card-header" data-fcard-toggle="' + esc(file.id) + '">';
  h += '<span class="file-card-chevron">\\u25BC</span>';
  h += '<span class="file-card-label">\\u{1F4C4} CLAUDE.md</span>';
  h += '<span class="file-card-scope">' + esc(file.scope) + '</span>';
  h += '<span class="file-card-tokens">' + fmt(ft) + 't</span>';
  h += '</div>';
  h += '<div class="file-body">';
  h += '<div class="file-path">' + esc(file.filePath) + '</div>';

  if (!file.exists) {
    h += '<div class="empty-file">File does not exist</div>';
  } else if (file.sections.length === 1 && file.sections[0].name === '(empty file)') {
    h += '<div class="empty-file">Empty file (0 tokens)</div>';
  } else {
    for (const sec of file.sections) {
      const p = pendingChanges[file.id];
      const en = p && p[sec.name] !== undefined ? p[sec.name] : sec.enabled;
      if (sec.name === '_preamble') { h += '<div class="preamble-note">File header (always included)</div>'; continue; }
      h += '<div class="section-row">';
      h += '<div class="sec-toggle' + (en ? ' on' : '') + '" data-sec="' + esc(file.id) + '::' + esc(sec.name) + '"></div>';
      h += '<div class="sec-info"><div class="sec-name' + (en ? '' : ' off') + '">' + esc(sec.name) + '</div>';
      h += '<div class="sec-preview">' + esc(sec.preview) + '</div></div>';
      h += '<span class="sec-tokens">' + fmt(sec.tokens) + 't</span>';
      h += '</div>';
    }
    const disCount = file.sections.filter(s => {
      const p = pendingChanges[file.id];
      const en = p && p[s.name] !== undefined ? p[s.name] : s.enabled;
      return !en && s.name !== '_preamble';
    }).length;
    h += '<div class="apply-row">';
    h += '<span class="apply-status' + (hasChanges ? ' has-changes' : '') + '">';
    h += hasChanges ? 'Unsaved changes' : disCount ? disCount + ' section' + (disCount > 1 ? 's' : '') + ' disabled' : 'All sections active';
    h += '</span><div>';
    if (disCount && !hasChanges) h += '<span class="restore-btn" data-restore="' + esc(file.id) + '">Restore all</span>';
    h += '<button class="apply-btn" data-apply="' + esc(file.id) + '"' + (hasChanges ? '' : ' disabled') + '>Apply to disk</button>';
    h += '</div></div>';
  }
  h += '</div></div>';
  return h;
}

function renderSkillItem(item) {
  const badge = item.type === 'mcp' ? 'badge-mcp' : item.type === 'command' ? 'badge-command' : item.type === 'agent' ? 'badge-agent' : 'badge-skill';
  let h = '<div class="skill-row">';
  h += '<span class="skill-type-badge ' + badge + '">' + esc(item.type) + '</span>';
  h += '<div class="skill-info"><div class="skill-name">' + esc(item.name) + '</div>';
  if (item.desc) h += '<div class="skill-desc">' + esc(item.desc) + '</div>';
  h += '</div>';
  if (item.descTokens) {
    h += '<span class="skill-tokens" title="Always loaded / if invoked">' + fmt(item.descTokens) + 't <span style="opacity:0.4">/ ' + fmt(item.tokens) + 't</span></span>';
  } else {
    h += '<span class="skill-tokens">' + fmt(item.tokens) + 't</span>';
  }
  h += '</div>';
  return h;
}

let lastNodes = [];
function render() {
  const nodes = buildTree();
  lastNodes = nodes;
  let totalTokens = 0;
  for (const n of nodes) totalTokens += n.tokens;

  let html = '';
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const vis = isVisible(nodes, i);
    const ownTokens = n.tokens; // baseline (descTokens for skills)
    const ownFullTokens = n.fullTokens; // potential (full content)
    const pct = (ownTokens / BUDGET) * 100;
    const fullPct = (ownFullTokens / BUDGET) * 100;
    const hasItems = n.items.length > 0;
    const hasChildren = (i + 1 < nodes.length && nodes[i + 1].depth > n.depth);
    const canCollapse = hasItems || hasChildren;
    const isCollapsed = !!collapsedNodes[n.id];

    // Badge
    let badgeHtml = '';
    if (hasItems) {
      const hasFile = n.items.some(x => x._type === 'file');
      const hasSkill = n.items.some(x => x._type === 'skill');
      if (hasFile && hasSkill) badgeHtml = '<span class="node-badge badge-mixed">' + n.items.length + ' items</span>';
      else if (hasFile) badgeHtml = '<span class="node-badge badge-claudemd">CLAUDE.md</span>';
      else badgeHtml = '<span class="node-badge badge-skills">' + n.items.length + ' items</span>';
    }

    html += '<div class="tree-node' + (isCollapsed ? ' collapsed' : '') + (hasItems ? ' has-items' : '') + (vis ? '' : ' hidden') + '" data-node="' + esc(n.id) + '">';

    // Reddit-style threading lines
    for (let d = 0; d < n.depth; d++) {
      html += '<div class="tree-line" data-collapse-depth="' + d + '" style="left:' + (23 + d * 24) + 'px"></div>';
    }

    // Row with depth indent
    html += '<div class="node-row" style="padding-left:' + (16 + n.depth * 24) + 'px" data-node-toggle="' + esc(n.id) + '">';
    html += '<span class="node-chevron' + (canCollapse ? '' : ' empty') + '">\\u25BC</span>';
    html += '<span class="node-icon">' + n.icon + '</span>';
    html += '<span class="node-label">' + esc(n.label) + '</span>';
    html += badgeHtml;
    if (n.scope) {
      const scopeClass = n.scope.includes('only') ? 'scope-project' : 'scope-global';
      html += '<span class="node-scope ' + scopeClass + '">' + esc(n.scope) + '</span>';
    }
    html += '<span class="node-spacer"></span>';

    if (ownTokens > 0 || ownFullTokens > 0) {
      html += '<span class="node-impact">';
      html += '<span class="node-impact-bar" style="position:relative">';
      if (ownFullTokens > ownTokens) {
        html += '<span class="node-impact-fill" style="width:' + Math.min(fullPct * 2, 100) + '%;background:' + barColor(pct) + ';opacity:0.25;position:absolute;top:0;left:0;height:100%"></span>';
      }
      html += '<span class="node-impact-fill" style="width:' + Math.min(pct * 2, 100) + '%;background:' + barColor(pct) + ';position:relative;z-index:1"></span>';
      html += '</span>';
      html += '<span class="node-impact-text">' + fmt(ownTokens) + 't</span>';
      html += '<span class="node-impact-pct">' + pct.toFixed(1) + '%</span>';
      if (ownFullTokens > ownTokens) {
        html += '<span class="node-impact-potential" title="If all skills invoked">' + fullPct.toFixed(1) + '%</span>';
      }
      html += '</span>';
    }
    html += '</div>';

    // Body: render items if this node has them
    if (hasItems) {
      html += '<div class="node-body" style="padding-left:' + (40 + n.depth * 24) + 'px">';
      for (const item of n.items) {
        if (item._type === 'file') html += renderFileCard(item._data);
        else html += renderSkillItem(item);
      }
      html += '</div>';
    }

    html += '</div>';
  }

  document.getElementById('content').innerHTML = html;

  // Per-repo budget bars with baseline (always loaded) vs potential (if all invoked)
  // Baseline = CLAUDE.md + skill descriptions + MCP tool schemas
  // Potential = baseline + full skill content
  let budgetHtml = '';
  for (const repo of REPOS) {
    const fileTokens = repo.fileIds.reduce((s, fid) => {
      const f = filesData.find(x => x.id === fid);
      return f ? s + effTokens(f) : s;
    }, 0);

    // MCP tokens for this repo
    const repoMcpTokens = mcpData.reduce((s, mcp) => {
      if (mcp.pluginScope === 'user') return s + mcp.estimatedTokens;
      if (mcp.pluginScope === 'project' && mcp.pluginProjectPath === repo.path) return s + mcp.estimatedTokens;
      return s;
    }, 0);

    // Skills: baseline (descriptions only) vs potential (full content)
    let skillDescTokens = 0;
    let skillFullTokens = 0;
    for (const sk of skillsData.items) {
      let applies = false;
      if (sk.pluginScope === 'user') applies = true;
      else if (sk.pluginScope === 'project' && sk.pluginProjectPath === repo.path) applies = true;
      else if ((repo.customLocs || []).includes(sk.location)) applies = true;
      else if (sk.location === 'agents' && !sk.pluginScope) applies = true;
      if (applies) {
        skillDescTokens += (sk.descTokens || 0);
        skillFullTokens += sk.tokens;
      }
    }

    const baseline = fileTokens + skillDescTokens + repoMcpTokens;
    const potential = fileTokens + skillFullTokens + repoMcpTokens;
    const basePct = (baseline / BUDGET) * 100;
    const potPct = (potential / BUDGET) * 100;
    const baseCol = barColor(basePct);
    budgetHtml += '<div class="repo-budget-row">';
    budgetHtml += '<span class="repo-budget-label">' + esc(repo.label) + '</span>';
    budgetHtml += '<span class="repo-budget-track">';
    budgetHtml += '<span class="repo-budget-fill" style="width:' + Math.min(potPct, 100) + '%;background:' + baseCol + ';opacity:0.25"></span>';
    budgetHtml += '<span class="repo-budget-fill repo-budget-fill-base" style="width:' + Math.min(basePct, 100) + '%;background:' + baseCol + '"></span>';
    budgetHtml += '</span>';
    budgetHtml += '<span class="repo-budget-tokens">' + fmt(baseline) + 't</span>';
    budgetHtml += '<span class="repo-budget-pct" style="color:' + baseCol + '">' + basePct.toFixed(1) + '%</span>';
    budgetHtml += '<span class="repo-budget-potential" title="If all skills invoked">' + potPct.toFixed(1) + '%</span>';
    budgetHtml += '</div>';
  }
  document.getElementById('repoBudgets').innerHTML = budgetHtml;

  const fileCount = filesData.filter(f => f.exists).length;
  const skillCount = skillsData.items.length;
  const mcpCount = mcpData.length;
  document.getElementById('headerBadge').textContent = fileCount + ' files / ' + skillCount + ' skills / ' + mcpCount + ' MCP';

  // --- Events ---
  // Tree node collapse
  document.querySelectorAll('[data-node-toggle]').forEach(el => {
    el.addEventListener('click', () => {
      const id = el.dataset.nodeToggle;
      const node = el.closest('.tree-node');
      if (node.querySelector('.node-body') || document.querySelector('.tree-node[data-node="' + id + '"] + .tree-node')) {
        collapsedNodes[id] = !collapsedNodes[id];
        if (!collapsedNodes[id]) delete collapsedNodes[id];
        saveCollapsed();
        render();
      }
    });
  });

  // Click tree lines to collapse parent at that depth (Reddit-style)
  document.querySelectorAll('.tree-line').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const depth = parseInt(el.dataset.collapseDepth);
      const thisNode = el.closest('.tree-node');
      // Walk backwards in the DOM to find the parent node at that depth
      const allNodes = [...document.querySelectorAll('.tree-node')];
      const idx = allNodes.indexOf(thisNode);
      for (let i = idx - 1; i >= 0; i--) {
        const nid = allNodes[i].dataset.node;
        const nd = lastNodes.find(x => x.id === nid);
        if (nd && nd.depth === depth) {
          collapsedNodes[nid] = true;
          saveCollapsed();
          render();
          break;
        }
      }
    });
  });

  // File card collapse
  document.querySelectorAll('[data-fcard-toggle]').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      el.closest('.file-card').classList.toggle('collapsed');
    });
  });

  // Section toggles
  document.querySelectorAll('.sec-toggle').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const [fid, sn] = el.dataset.sec.split('::');
      if (!pendingChanges[fid]) pendingChanges[fid] = {};
      const f = filesData.find(x => x.id === fid);
      const sec = f.sections.find(s => s.name === sn);
      const cur = pendingChanges[fid][sn] !== undefined ? pendingChanges[fid][sn] : sec.enabled;
      pendingChanges[fid][sn] = !cur;
      if (pendingChanges[fid][sn] === sec.enabled) {
        delete pendingChanges[fid][sn];
        if (!Object.keys(pendingChanges[fid]).length) delete pendingChanges[fid];
      }
      render();
    });
  });

  // Apply buttons
  document.querySelectorAll('[data-apply]').forEach(el => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const fid = el.dataset.apply;
      const f = filesData.find(x => x.id === fid);
      const p = pendingChanges[fid] || {};
      const enabled = f.sections.filter(s => {
        const en = p[s.name] !== undefined ? p[s.name] : s.enabled;
        return en;
      }).map(s => s.name);
      el.textContent = 'Writing...'; el.disabled = true;
      try {
        const res = await fetch('/api/files/save', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileId: fid, enabledSections: enabled }),
        });
        const r = await res.json();
        if (r.ok) { el.textContent = 'Saved!'; el.classList.add('success'); setTimeout(loadData, 700); }
        else { el.textContent = 'Error'; el.classList.add('error'); setTimeout(render, 1200); }
      } catch { el.textContent = 'Failed'; el.classList.add('error'); setTimeout(render, 1200); }
    });
  });

  // Restore buttons
  document.querySelectorAll('[data-restore]').forEach(el => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const fid = el.dataset.restore;
      const f = filesData.find(x => x.id === fid);
      const res = await fetch('/api/files/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: fid, enabledSections: f.sections.map(s => s.name) }),
      });
      if ((await res.json()).ok) loadData();
    });
  });

  renderFolders();
}

function renderFolders() {
  let h = '';
  for (const f of foldersData) {
    h += '<div class="folder-item">';
    h += '<span class="folder-item-path">' + esc(f.label) + '</span>';
    h += '<span class="folder-remove" data-rm-folder="' + esc(f.path) + '">remove</span>';
    h += '</div>';
  }
  document.getElementById('folderList').innerHTML = h;

  document.querySelectorAll('[data-rm-folder]').forEach(el => {
    el.addEventListener('click', async () => {
      const res = await fetch('/api/folders/remove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: el.dataset.rmFolder }),
      });
      if ((await res.json()).ok) loadData();
    });
  });
}

document.getElementById('folderAddBtn').addEventListener('click', addFolder);
document.getElementById('folderInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addFolder();
});

async function addFolder() {
  const input = document.getElementById('folderInput');
  const errEl = document.getElementById('folderError');
  const val = input.value.trim();
  if (!val) return;
  errEl.textContent = '';
  try {
    const res = await fetch('/api/folders/add', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: val }),
    });
    const result = await res.json();
    if (result.ok) { input.value = ''; loadData(); }
    else errEl.textContent = result.error || 'Failed to add folder';
  } catch (err) { errEl.textContent = 'Request failed'; }
}

loadData();

// Live updates via SSE
const evtSource = new EventSource('/api/events');
evtSource.onmessage = (e) => {
  if (e.data === 'reload') loadData();
};
</script>
</body>
</html>`;

// File watching for live updates
let watchers = new Set();
const sseClients = new Set();

function startWatching() {
  // Watch CLAUDE.md files in tracked folders + global
  const FILES = buildFiles();
  for (const f of FILES) {
    try {
      const dir = path.dirname(f.filePath);
      if (!fs.existsSync(dir)) continue;
      const w = fs.watch(dir, (event, filename) => {
        if (filename === 'CLAUDE.md') notifyClients();
      });
      watchers.add(w);
    } catch (e) {}
  }
  // Watch plugin/skill dirs for changes
  const pluginBase = path.join(HOME, '.claude/plugins/cache');
  try {
    if (fs.existsSync(pluginBase)) {
      const w = fs.watch(pluginBase, { recursive: true }, () => notifyClients());
      watchers.add(w);
    }
  } catch (e) {}
}

function restartWatchers() {
  for (const w of watchers) { try { w.close(); } catch {} }
  watchers = new Set();
  startWatching();
}

let notifyTimeout = null;
function notifyClients() {
  // Debounce: batch rapid changes into one notification
  if (notifyTimeout) clearTimeout(notifyTimeout);
  notifyTimeout = setTimeout(() => {
    for (const client of sseClients) {
      try { client.write('data: reload\\n\\n'); } catch { sseClients.delete(client); }
    }
  }, 300);
}

startWatching();

// Server
const server = http.createServer((req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // Serve UI
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(HTML);
    return;
  }

  // SSE: live updates
  if (req.url === '/api/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write('data: connected\\n\\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // API: get files
  if (req.url === '/api/files' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getFilesData()));
    return;
  }

  // API: get skills
  if (req.url === '/api/skills' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(scanSkills()));
    return;
  }

  if (req.url === '/api/mcp' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(scanMcpServers()));
    return;
  }

  // API: get repos (for client budget calculation)
  if (req.url === '/api/repos' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(buildRepos()));
    return;
  }

  // API: get tracked folders
  if (req.url === '/api/folders' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const folders = getTrackedFolders();
    res.end(JSON.stringify(folders.map(f => {
      const rel = f.startsWith(HOME) ? '~/' + f.slice(HOME.length + 1) : f;
      return { path: f, label: rel };
    })));
    return;
  }

  // API: add folder
  if (req.url === '/api/folders/add' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        let { folder } = JSON.parse(body);
        // Expand ~ to HOME
        if (folder.startsWith('~/')) folder = path.join(HOME, folder.slice(2));
        folder = path.resolve(folder);
        if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Directory not found: ' + folder }));
          return;
        }
        const config = loadConfig();
        if (!config.folders) config.folders = [...discoverFolders()];
        if (!config.folders.includes(folder)) {
          config.folders.push(folder);
          saveConfig(config);
          restartWatchers();
          notifyClients();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, folder }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: remove folder
  if (req.url === '/api/folders/remove' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        let { folder } = JSON.parse(body);
        if (folder.startsWith('~/')) folder = path.join(HOME, folder.slice(2));
        folder = path.resolve(folder);
        const config = loadConfig();
        if (!config.folders) config.folders = [...discoverFolders()];
        config.folders = config.folders.filter(f => f !== folder);
        saveConfig(config);
        restartWatchers();
        notifyClients();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: save file
  if (req.url === '/api/files/save' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { fileId, enabledSections } = JSON.parse(body);
        const result = applyFile(fileId, enabledSections);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`\n  Claude Manager running at http://localhost:${PORT}\n`);
  console.log('  Managing files:');
  buildFiles().forEach(f => {
    const exists = fs.existsSync(f.filePath);
    console.log(`    ${exists ? '\u2713' : '\u2717'} ${f.label}`);
  });
  console.log('');
});
