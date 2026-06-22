import React, { useState, useCallback, useRef, useEffect, useMemo } from "react";
import Papa from "papaparse";
import { extractEntityName, inferComponentType, deriveModule, smartSplitCode, getLanguageFromFilename } from "./extractor";
import { get, set } from "idb-keyval";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";

class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { hasError: false }; }
  static getDerivedStateFromError(error) { return { hasError: true }; }
  componentDidCatch(error, errorInfo) { console.error("Uncaught error:", error, errorInfo); }
  render() {
    if (this.state.hasError) return <div style={{padding: 24, color: "#f87171"}}>Something went wrong rendering the UI. Please check the console.</div>;
    return this.props.children; 
  }
}

// ═══════════════════════════════════════════════════════════════
//  PROMPTS  — snippet-aware, schema-explicit
// ═══════════════════════════════════════════════════════════════
const DEFAULT_PROMPTS = {
  s1:
`You are a code snippet pre-processor for a large-scale project indexer.

⚠️  You are analyzing ONE SNIPPET — a logical section extracted from a larger source file. The snippet may reference classes, functions, or variables defined in OTHER snippets of the same file or in other files entirely.

Return ONLY valid JSON with EXACTLY these fields:
{
  "is_valid_code": true,
  "entity_name": "PrimaryClassName or functionName or empty string",
  "snippet_type": "class_definition | class_body | function | interface | object | config | test | imports_only | mixed"
}

Rules:
- is_valid_code = false ONLY for: pure import/export blocks, blank files, auto-generated stubs with no logic
- entity_name = the primary class, object, fun, or interface NAME declared in this snippet. Empty string if this snippet is the interior of a declaration that started in a prior snippet.
- snippet_type = best structural description of this chunk.`,

  s2:
`You are a software architect analyzing a CODE SNIPPET from a larger project.

⚠️  SNIPPET RULES — read before every analysis:
1. This is ONE CHUNK of a larger file. The full class/function may span multiple snippets before and after this one.
2. SUMMARY describes ONLY what is directly visible in THIS snippet. Do not assume or invent behavior from code outside the snippet.
3. RELATIONS captures everything this snippet REFERENCES but does NOT define — superclasses, injected types, DAO interfaces, external services, platform APIs, constants from other files. If something is used but its definition is not in this snippet → it goes in relations, never in summary.
4. NOTABLE PATTERNS captures design patterns/idioms directly observable here (e.g. "Repository pattern", "StateFlow observer", "Hilt constructor injection", "Strategy pattern", "Factory method"). Empty string if none clearly visible.`,

  s3:
`You are a senior engineer reviewing a CODE SNIPPET for quality, risk, and dependencies.

⚠️  SNIPPET RULES — read before every review:
1. This is a PARTIAL VIEW. Missing closing braces, undefined identifiers, or truncated logic are expected — the code continues in adjacent snippets. Do NOT penalize complexity or flag errors for apparent incompleteness.
2. RELATIONS & DEPENDENCIES: List every class, interface, DAO, service, API, or library that this snippet USES but does NOT DEFINE. This is the dependency map — be thorough. Include: superclasses/interfaces, injected parameters, called external functions, platform APIs, coroutine scopes, dispatchers.
3. COMPLEXITY REASON: One sentence explaining why you gave the score, referencing specific code elements.
4. REFACTORING: Only report issues directly observable in this snippet. Never speculate about unseen code.

Complexity: 1–3 simple/clear · 4–6 moderate branching or state · 7–9 complex, high cognitive load, multiple concerns · 10 unmaintainable, needs immediate refactor.`,
};

// Stage 4 synthesis prompt (not user-editable, always injected fresh)
const SYNTHESIS_SYSTEM =
`You are a principal software architect synthesizing a full picture of a codebase from its analyzed snippet index.

You will receive a structured manifest: each entry has an ID, location, architecture layer, entity name, summary, complexity score, notable patterns, and declared dependencies.

Write a comprehensive architectural report. Be specific — reference actual component names and IDs from the manifest. Do not pad with generic advice.

Return ONLY valid JSON with EXACTLY these fields:
{
  "project_overview": "<2–3 paragraphs: what this project does, its scale, primary tech stack, and dominant language>",
  "architecture_assessment": "<how well is the codebase layered? Are concerns separated? Coupling issues? 2–3 paragraphs.>",
  "dominant_patterns": ["<pattern with example component>"],
  "critical_paths": ["<key data/logic flow described with actual component names>"],
  "high_risk_areas": [{"id":"<snippet ID>","entity":"<name>","reason":"<specific risk>"}],
  "tech_debt_summary": "<overall tech debt picture referencing specific files or patterns>",
  "missing_or_unclear": ["<things referenced across the index that seem undefined or absent>"],
  "recommendations": ["<specific actionable recommendation referencing real components>"]
}`;

// ═══════════════════════════════════════════════════════════════
//  TAXONOMY
// ═══════════════════════════════════════════════════════════════
const ARCH_LAYERS = [
  "UI · Screen","UI · Component","UI · Dialog",
  "ViewModel","Use Case",
  "Repository","Service","Manager",
  "Data · DAO","Data · Entity","Data · DTO",
  "DI · Module",
  "Utility","Validator","Mapper","Parser",
  "Importer","Exporter","Seeder",
  "Test · Unit","Test · Instrumented",
];

const LAYER_COLORS = {
  "UI · Screen":"#3b82f6","UI · Component":"#60a5fa","UI · Dialog":"#93c5fd",
  "ViewModel":"#8b5cf6","Use Case":"#a78bfa",
  "Repository":"#10b981","Service":"#34d399","Manager":"#6ee7b7",
  "Data · DAO":"#f59e0b","Data · Entity":"#fbbf24","Data · DTO":"#fcd34d",
  "DI · Module":"#ef4444",
  "Utility":"#64748b","Validator":"#475569","Mapper":"#334155","Parser":"#1e293b",
  "Importer":"#0ea5e9","Exporter":"#38bdf8",
  "Seeder":"#84cc16",
  "Test · Unit":"#f97316","Test · Instrumented":"#fb923c",
};

function complexityColor(n) {
  if (!n) return "#374151";
  if (n >= 9) return "#ef4444";
  if (n >= 7) return "#f97316";
  if (n >= 5) return "#eab308";
  return "#34d399";
}

// ═══════════════════════════════════════════════════════════════
//  PROMPT BUILDER
// ═══════════════════════════════════════════════════════════════
function buildSystemPrompt(stage, toggles, basePrompt, prevResult = {}) {
  let prompt = basePrompt;

  // Inject prior-stage context
  if (stage >= 2 && prevResult) {
    const ctx = [];
    if (prevResult.entity_name) ctx.push(`Entity name: ${prevResult.entity_name}`);
    if (prevResult.snippet_type) ctx.push(`Snippet type: ${prevResult.snippet_type}`);
    if (stage === 3) {
      if (prevResult.summary) ctx.push(`S2 summary: ${String(prevResult.summary).slice(0, 240)}`);
      if (prevResult.architecture_layer) ctx.push(`Layer: ${prevResult.architecture_layer}`);
    }
    if (ctx.length) prompt += `\n\nContext from prior stage:\n${ctx.join("\n")}`;
  }

  if (stage === 2) {
    const fields = [];
    if (toggles.s2Architecture) {
      fields.push(`  "architecture_layer": "<one of: ${ARCH_LAYERS.join(" | ")}>"`);
    }
    if (toggles.s2Summary) {
      fields.push(`  "summary": "<entity role and what this specific snippet does — 2–3 sentences, only observable behaviour>"`);
    }
    fields.push(`  "notable_patterns": "<design patterns or idioms directly visible here, or empty string>"`);
    fields.push(`  "relations": "<comma-separated: classes/interfaces/services USED but NOT DEFINED in this snippet>"`);
    if (fields.length) {
      prompt += `\n\nReturn this exact JSON schema:\n{\n${fields.join(",\n")}\n}`;
    }
  } else if (stage === 3) {
    const fields = [];
    if (toggles.s3Complexity) {
      fields.push(`  "complexity_score": <integer 1–10>`);
      fields.push(`  "complexity_reason": "<one sentence referencing specific code elements>"`);
    }
    if (toggles.s3Refactoring) {
      fields.push(`  "refactoring_tech_debt": "<specific observable issue, or empty string>"`);
    }
    if (toggles.s3Relations) {
      fields.push(`  "relations_dependencies": "<comprehensive comma-separated dependency list — superclasses, injected types, external services, platform APIs>"`);
    }
    if (fields.length) {
      prompt += `\n\nReturn this exact JSON schema:\n{\n${fields.join(",\n")}\n}`;
    }
  }

  return prompt;
}

// ═══════════════════════════════════════════════════════════════
//  AI CALL
// ═══════════════════════════════════════════════════════════════
const parseJSON = (text) => {
  text = text.replace(/^```json\s*/m,"").replace(/^```\s*/m,"").replace(/```\s*$/m,"").trim();
  try { return JSON.parse(text); } catch {}
  const match = text.match(/\{[\s\S]*\}/);
  if (match) return JSON.parse(match[0]);
  throw new Error("No valid JSON in response");
};

async function callAI(row, prevResult, config, toggles, stage, customPrompts, extraSystem) {
  const sysPrompt = extraSystem || buildSystemPrompt(stage, toggles, customPrompts[`s${stage}`], prevResult);

  // Rich user message — includes line range and chunk position for snippet awareness
  const chunkInfo = row["Chunk Info"] ? `\n📍 Position: ${row["Chunk Info"]}` : "";
  const lineInfo  = (row["Start Line"] && row["End Line"])
    ? `\n📍 Lines ${row["Start Line"]}–${row["End Line"]} of source file` : "";
  const userMsg = `File: ${row["Location"]}${lineInfo}${chunkInfo}\n\nCode snippet:\n\`\`\`\n${row["Code Snippet"]}\n\`\`\`\n\nAnalyze and return the JSON.`;

  const body_oai = (sys, usr) => JSON.stringify({
    model: config.model, max_tokens: 1500,
    messages: [{ role:"system", content:sys },{ role:"user", content:usr }],
    response_format: { type:"json_object" }, stream: false,
  });

  if (["OpenAI-Compatible","Alibaba","OpenRouter","Zenmux"].includes(config.provider)) {
    const res = await fetch(config.url, {
      method:"POST",
      headers:{ "Content-Type":"application/json", ...(config.key?{Authorization:`Bearer ${config.key}`}:{}) },
      body: body_oai(sysPrompt, userMsg),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return parseJSON((await res.json()).choices[0].message.content);
  }

  if (config.provider === "Gemini") {
    const res = await fetch(`${config.url}/v1beta/models/${config.model}:generateContent?key=${config.key}`, {
      method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({
        system_instruction:{ parts:[{text:sysPrompt}] },
        contents:[{role:"user",parts:[{text:userMsg}]}],
        generationConfig:{ responseMimeType:"application/json" },
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return parseJSON((await res.json()).candidates[0].content.parts[0].text);
  }

  if (config.provider === "Anthropic") {
    const res = await fetch(config.url, {
      method:"POST",
      headers:{ "Content-Type":"application/json","x-api-key":config.key,
        "anthropic-version":"2023-06-01","anthropic-dangerously-allow-browser":"true" },
      body: JSON.stringify({ model:config.model, max_tokens:1500,
        system:sysPrompt, messages:[{role:"user",content:userMsg}] }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return parseJSON((await res.json()).content[0].text);
  }

  throw new Error(`Unknown provider: ${config.provider}`);
}

// ═══════════════════════════════════════════════════════════════
//  DIRECTORY WALKER
// ═══════════════════════════════════════════════════════════════
const ALLOWED_EXTS = [
  ".kt",".java",".js",".jsx",".ts",".tsx",
  ".py",".cpp",".c",".go",".cs",".swift",
  ".rs",".rb",".dart",".scala",
];
const SKIP_DIRS = new Set(["node_modules","build","dist",".gradle",".git","__pycache__",".idea"]);

async function processDirectory(dirHandle, path="", fileList=[]) {
  for await (const entry of dirHandle.values()) {
    if (entry.kind==="file" && ALLOWED_EXTS.some(e=>entry.name.endsWith(e))) {
      const text = await (await entry.getFile()).text();
      fileList.push({ path:`${path}${entry.name}`, name:entry.name, content:text });
    } else if (entry.kind==="directory" && !entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)) {
      await processDirectory(entry, `${path}${entry.name}/`, fileList);
    }
  }
  return fileList;
}

// ═══════════════════════════════════════════════════════════════
//  REPORT VIEW COMPONENT
// ═══════════════════════════════════════════════════════════════
function ReportView({ csvData, results, config, customPrompts, aiToggles, isRunning }) {
  const [synthesis,        setSynthesis]        = useState(null);
  const [synthesisRunning, setSynthesisRunning] = useState(false);
  const [synthesisError,   setSynthesisError]   = useState("");

  // ── Derived stats ──────────────────────────────────────────
  const total    = csvData.length;
  const analyzed = Object.values(results).filter(r=>r.stage>=2).length;
  const s3done   = Object.values(results).filter(r=>r.stage>=3).length;
  const skipped  = Object.values(results).filter(r=>r.skip).length;

  const layerCounts = {};
  const complexityBuckets = {1:0,2:0,3:0,4:0,5:0,6:0,7:0,8:0,9:0,10:0};
  const allRelations = {};
  const techDebtItems = [];
  const highRisk = [];

  csvData.forEach((row,i) => {
    const res = results[i]||{};
    const layer = res.architecture_layer || row["Architecture Layer"] || "Unknown";
    layerCounts[layer] = (layerCounts[layer]||0)+1;

    const c = Number(res.complexity_score);
    if (c>=1&&c<=10) complexityBuckets[c]++;

    if (res.relations_dependencies) {
      res.relations_dependencies.split(",").map(s=>s.trim()).filter(Boolean).forEach(dep=>{
        allRelations[dep] = (allRelations[dep]||0)+1;
      });
    }

    if (res.refactoring_tech_debt?.trim()) {
      techDebtItems.push({
        id: row.ID, entity: res.entity_name||row["Entity Name"]||"",
        layer, debt: res.refactoring_tech_debt, complexity: c||0,
      });
    }

    if (c>=8) {
      highRisk.push({
        id:row.ID, entity:res.entity_name||row["Entity Name"]||"",
        layer, score:c, reason:res.complexity_reason||"",
        location:row.Location||"",
      });
    }
  });

  techDebtItems.sort((a,b)=>b.complexity-a.complexity);
  highRisk.sort((a,b)=>b.score-a.score);

  const topDeps = Object.entries(allRelations)
    .sort((a,b)=>b[1]-a[1]).slice(0,20);
  const maxLayerCount = Math.max(...Object.values(layerCounts),1);
  const maxComplex    = Math.max(...Object.values(complexityBuckets),1);

  // ── Stage 4: run synthesis ──────────────────────────────────
  const runSynthesis = async () => {
    if (!analyzed) return;
    setSynthesisRunning(true);
    setSynthesisError("");
    try {
      const manifest = csvData
        .map((row,i)=>{
          const res = results[i]||{};
          if ((res.stage||0)<2) return null;
          return [
            row.ID,
            row.Location||"",
            res.architecture_layer||row["Architecture Layer"]||"",
            res.entity_name||row["Entity Name"]||"",
            String(res.summary||"").slice(0,200),
            res.complexity_score||"",
            res.notable_patterns||"",
            res.relations_dependencies||res.relations||"",
          ].join(" | ");
        })
        .filter(Boolean)
        .join("\n");

      const header = "ID | Location | Layer | Entity | Summary | Complexity | Patterns | Dependencies\n";
      const userMsg = `Project snippet manifest (${analyzed} snippets):\n\n${header}${manifest}\n\nGenerate the architectural report JSON.`;

      const parsed = await callAI(
        { "Location":"[full manifest]","Code Snippet":userMsg,"Start Line":"","End Line":"" },
        {}, config, aiToggles, 4, customPrompts, SYNTHESIS_SYSTEM
      );
      setSynthesis(parsed);
    } catch(e) {
      setSynthesisError(e.message);
    } finally {
      setSynthesisRunning(false);
    }
  };

  // ── HTML report export ──────────────────────────────────────
  const exportHTMLReport = () => {
    const now = new Date().toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"});
    const techDebtRows = techDebtItems.slice(0,50).map(t=>
      `<tr><td>${t.id}</td><td>${t.entity}</td><td>${t.layer}</td><td style="color:${complexityColor(t.complexity)};font-weight:700">${t.complexity||"–"}</td><td>${t.debt}</td></tr>`
    ).join("");
    const riskRows = highRisk.map(r=>
      `<tr><td style="color:${complexityColor(r.score)};font-weight:700">${r.score}</td><td>${r.id}</td><td>${r.entity}</td><td>${r.location}</td><td>${r.reason}</td></tr>`
    ).join("");
    const layerRows = Object.entries(layerCounts).sort((a,b)=>b[1]-a[1]).map(([l,c])=>
      `<tr><td><span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:${LAYER_COLORS[l]||"#64748b"};margin-right:6px;vertical-align:middle"></span>${l}</td><td>${c}</td><td style="width:60%"><div style="height:10px;background:${LAYER_COLORS[l]||"#64748b"};border-radius:4px;width:${Math.round((c/maxLayerCount)*100)}%;opacity:0.85"></div></td></tr>`
    ).join("");
    const synthHtml = synthesis ? `
      <h2>🧠 AI Architectural Synthesis</h2>
      <h3>Project Overview</h3><p>${synthesis.project_overview||""}</p>
      <h3>Architecture Assessment</h3><p>${synthesis.architecture_assessment||""}</p>
      <h3>Dominant Patterns</h3><ul>${(synthesis.dominant_patterns||[]).map(p=>`<li>${p}</li>`).join("")}</ul>
      <h3>Critical Paths</h3><ul>${(synthesis.critical_paths||[]).map(p=>`<li>${p}</li>`).join("")}</ul>
      <h3>Tech Debt Summary</h3><p>${synthesis.tech_debt_summary||""}</p>
      <h3>Missing / Unclear</h3><ul>${(synthesis.missing_or_unclear||[]).map(m=>`<li>${m}</li>`).join("")}</ul>
      <h3>Recommendations</h3><ol>${(synthesis.recommendations||[]).map(r=>`<li>${r}</li>`).join("")}</ol>
    ` : "<p><em>Run Stage 4 Synthesis to generate the AI narrative.</em></p>";

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Architecture Report</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1117;color:#e2e8f0;max-width:1100px;margin:0 auto;padding:32px}
h1{color:#f1f5f9;border-bottom:2px solid #3b82f6;padding-bottom:12px}h2{color:#94a3b8;margin-top:40px}h3{color:#cbd5e1}
table{width:100%;border-collapse:collapse;margin:16px 0}th{background:#1e293b;padding:10px 14px;text-align:left;color:#94a3b8;font-size:13px}
td{padding:9px 14px;border-bottom:1px solid #1e293b;font-size:13px;vertical-align:top}
.stat{display:inline-block;background:#1e293b;padding:16px 24px;border-radius:10px;margin:8px;text-align:center}
.stat-n{font-size:32px;font-weight:800;color:#3b82f6}.stat-l{color:#64748b;font-size:13px}
p{line-height:1.7;color:#cbd5e1}ul,ol{color:#cbd5e1;line-height:1.8}
</style></head><body>
<h1>📊 Architecture Report</h1>
<p style="color:#64748b">Generated ${now} · ${total} snippets · ${analyzed} analyzed</p>
<div>
  <div class="stat"><div class="stat-n">${total}</div><div class="stat-l">Total Snippets</div></div>
  <div class="stat"><div class="stat-n">${analyzed}</div><div class="stat-l">S2 Analyzed</div></div>
  <div class="stat"><div class="stat-n">${s3done}</div><div class="stat-l">S3 Reviewed</div></div>
  <div class="stat"><div class="stat-n">${highRisk.length}</div><div class="stat-l">High Risk (8+)</div></div>
  <div class="stat"><div class="stat-n">${techDebtItems.length}</div><div class="stat-l">Tech Debt Items</div></div>
</div>
${synthHtml}
<h2>🏗 Architecture Layer Distribution</h2>
<table><tr><th>Layer</th><th>Count</th><th>Distribution</th></tr>${layerRows}</table>
<h2>🔥 High-Risk Snippets (Complexity ≥ 8)</h2>
<table><tr><th>Score</th><th>ID</th><th>Entity</th><th>Location</th><th>Reason</th></tr>${riskRows||"<tr><td colspan='5' style='color:#64748b'>None found</td></tr>"}</table>
<h2>🛠 Tech Debt Register</h2>
<table><tr><th>ID</th><th>Entity</th><th>Layer</th><th>⚡</th><th>Issue</th></tr>${techDebtRows||"<tr><td colspan='5' style='color:#64748b'>No tech debt items found</td></tr>"}</table>
</body></html>`;

    const blob = new Blob([html],{type:"text/html;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    Object.assign(document.createElement("a"),{href:url,download:"Architecture_Report.html"}).click();
    setTimeout(() => URL.revokeObjectURL(url), 100);
  };

  // ── Render ──────────────────────────────────────────────────
  const S = {
    card: { background:"#1e293b", borderRadius:10, padding:"18px 20px", border:"1px solid #334155" },
    h2:   { fontSize:14, fontWeight:700, color:"#94a3b8", margin:"0 0 14px 0", textTransform:"uppercase", letterSpacing:"0.05em" },
  };

  return (
    <div style={{display:"flex",flexDirection:"column",gap:20}}>

      {/* Summary cards */}
      <div style={{display:"flex",gap:14,flexWrap:"wrap"}}>
        {[
          {label:"Total Snippets",  value:total,               color:"#3b82f6"},
          {label:"S2 Analyzed",     value:analyzed,            color:"#10b981"},
          {label:"S3 Reviewed",     value:s3done,              color:"#8b5cf6"},
          {label:"High Risk (8+)",  value:highRisk.length,     color:"#ef4444"},
          {label:"Tech Debt Items", value:techDebtItems.length,color:"#f97316"},
          {label:"Skipped",         value:skipped,             color:"#64748b"},
        ].map(c=>(
          <div key={c.label} style={{...S.card,flex:"1 1 120px",textAlign:"center",borderLeft:`4px solid ${c.color}`}}>
            <div style={{fontSize:30,fontWeight:800,color:c.color}}>{c.value}</div>
            <div style={{fontSize:12,color:"#64748b",marginTop:4}}>{c.label}</div>
          </div>
        ))}
      </div>

      <div style={{display:"flex",gap:20,flexWrap:"wrap",alignItems:"flex-start"}}>

        {/* Layer distribution */}
        <div style={{...S.card,flex:"2 1 320px"}}>
          <p style={S.h2}>🏗 Architecture Layers</p>
          {Object.entries(layerCounts).sort((a,b)=>b[1]-a[1]).map(([layer,count])=>(
            <div key={layer} style={{marginBottom:8}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:3}}>
                <span style={{fontSize:12,color:"#cbd5e1",display:"flex",alignItems:"center",gap:6}}>
                  <span style={{display:"inline-block",width:10,height:10,borderRadius:2,background:LAYER_COLORS[layer]||"#64748b"}}/>
                  {layer}
                </span>
                <span style={{fontSize:12,color:"#64748b"}}>{count}</span>
              </div>
              <div style={{height:6,background:"#0f172a",borderRadius:99}}>
                <div style={{height:"100%",width:`${(count/maxLayerCount)*100}%`,background:LAYER_COLORS[layer]||"#64748b",borderRadius:99,opacity:0.85}}/>
              </div>
            </div>
          ))}
          {Object.keys(layerCounts).length===0 && <p style={{color:"#374151",fontSize:13}}>Run Stage 2 to populate layers.</p>}
        </div>

        {/* Complexity histogram */}
        <div style={{...S.card,flex:"1 1 220px"}}>
          <p style={S.h2}>⚡ Complexity Distribution</p>
          <div style={{display:"flex",alignItems:"flex-end",gap:4,height:120}}>
            {Object.entries(complexityBuckets).map(([score,count])=>(
              <div key={score} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:3}}>
                <span style={{fontSize:10,color:complexityColor(+score)}}>{count||""}</span>
                <div style={{
                  width:"100%",height:`${maxComplex>0?Math.max((count/maxComplex)*100,count>0?8:0):0}%`,
                  background:complexityColor(+score),borderRadius:"3px 3px 0 0",minHeight:count>0?4:0,
                }}/>
                <span style={{fontSize:10,color:"#475569"}}>{score}</span>
              </div>
            ))}
          </div>
          {s3done===0 && <p style={{color:"#374151",fontSize:12,marginTop:10}}>Run Stage 3 to populate.</p>}
        </div>

        {/* Top dependencies */}
        <div style={{...S.card,flex:"1 1 220px",maxHeight:310,overflowY:"auto"}}>
          <p style={S.h2}>🔗 Most Referenced</p>
          {topDeps.length===0
            ? <p style={{color:"#374151",fontSize:13}}>Run Stage 3 (Relations) to populate.</p>
            : topDeps.map(([dep,count])=>(
              <div key={dep} style={{display:"flex",justifyContent:"space-between",padding:"5px 0",borderBottom:"1px solid #0f172a"}}>
                <span style={{fontSize:12,color:"#cbd5e1",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:"80%"}}>{dep}</span>
                <span style={{fontSize:11,color:"#3b82f6",fontWeight:700,flexShrink:0}}>{count}×</span>
              </div>
          ))}
        </div>
      </div>

      {/* High-risk list */}
      <div style={S.card}>
        <p style={S.h2}>🔥 High-Risk Snippets (Complexity ≥ 8)</p>
        {highRisk.length===0
          ? <p style={{color:"#374151",fontSize:13}}>No high-risk snippets found. Run Stage 3 to detect them.</p>
          : (
            <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"#0f172a"}}>
                    {["Score","ID","Entity","Layer","Location","Reason"].map(h=>(
                      <th key={h} style={{padding:"8px 12px",textAlign:"left",color:"#64748b",fontWeight:600,whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {highRisk.map(r=>(
                    <tr key={r.id} style={{borderBottom:"1px solid #1e293b"}}>
                      <td style={{padding:"8px 12px",fontWeight:800,color:complexityColor(r.score),fontSize:15}}>{r.score}</td>
                      <td style={{padding:"8px 12px",fontFamily:"monospace",fontSize:11,color:"#64748b"}}>{r.id}</td>
                      <td style={{padding:"8px 12px",color:"#e2e8f0",fontWeight:600}}>{r.entity}</td>
                      <td style={{padding:"8px 12px"}}><span style={{background:"#1e293b",color:LAYER_COLORS[r.layer]||"#7dd3fc",padding:"2px 6px",borderRadius:4,fontSize:11}}>{r.layer}</span></td>
                      <td style={{padding:"8px 12px",color:"#64748b",fontSize:11}}>{r.location}</td>
                      <td style={{padding:"8px 12px",color:"#94a3b8"}}>{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </div>

      {/* Tech debt register */}
      <div style={S.card}>
        <p style={S.h2}>🛠 Tech Debt Register</p>
        {techDebtItems.length===0
          ? <p style={{color:"#374151",fontSize:13}}>No tech debt found. Run Stage 3 (Refactoring) to detect issues.</p>
          : (
            <div style={{overflowX:"auto",maxHeight:320,overflowY:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"#0f172a",position:"sticky",top:0}}>
                    {["ID","Entity","Layer","⚡","Issue"].map(h=>(
                      <th key={h} style={{padding:"8px 12px",textAlign:"left",color:"#64748b",fontWeight:600,whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {techDebtItems.map((t,i)=>(
                    <tr key={i} style={{borderBottom:"1px solid #0f172a"}}>
                      <td style={{padding:"7px 12px",fontFamily:"monospace",fontSize:11,color:"#64748b"}}>{t.id}</td>
                      <td style={{padding:"7px 12px",color:"#e2e8f0",fontWeight:600}}>{t.entity}</td>
                      <td style={{padding:"7px 12px"}}><span style={{background:"#1e293b",color:LAYER_COLORS[t.layer]||"#7dd3fc",padding:"2px 6px",borderRadius:4,fontSize:11}}>{t.layer}</span></td>
                      <td style={{padding:"7px 12px",fontWeight:700,color:complexityColor(t.complexity)}}>{t.complexity||"—"}</td>
                      <td style={{padding:"7px 12px",color:"#fca5a5"}}>{t.debt}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </div>

      {/* Stage 4 Synthesis */}
      <div style={S.card}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",flexWrap:"wrap",gap:12,marginBottom:16}}>
          <div>
            <p style={{...S.h2,marginBottom:4}}>🧠 Stage 4 — AI Architectural Synthesis</p>
            <p style={{fontSize:12,color:"#475569",margin:0}}>
              Sends all {analyzed} analyzed snippets (summaries only, no code) to the AI for a holistic architectural report.
              {analyzed<5 && " Analyze more snippets first for better results."}
            </p>
          </div>
          <div style={{display:"flex",gap:10,flexShrink:0}}>
            <button onClick={runSynthesis} disabled={synthesisRunning||isRunning||analyzed<1}
              style={{padding:"9px 20px",borderRadius:7,border:"none",fontWeight:700,fontSize:13,cursor:synthesisRunning||isRunning||analyzed<1?"not-allowed":"pointer",
                background:synthesisRunning||isRunning||analyzed<1?"#1e293b":"linear-gradient(135deg,#8b5cf6,#3b82f6)",
                color:synthesisRunning||isRunning||analyzed<1?"#475569":"white"}}>
              {synthesisRunning ? "Synthesizing…" : synthesis ? "↺ Re-synthesize" : "▶ Run Synthesis"}
            </button>
            <button onClick={exportHTMLReport}
              style={{padding:"9px 20px",borderRadius:7,border:"1px solid #10b981",background:"transparent",color:"#10b981",fontWeight:700,fontSize:13,cursor:"pointer"}}>
              ⬇ Export HTML
            </button>
          </div>
        </div>

        {synthesisError && <p style={{color:"#f87171",fontSize:13,background:"#1c0a0a",padding:"10px 14px",borderRadius:6}}>{synthesisError}</p>}

        {synthesis && (
          <div style={{display:"flex",flexDirection:"column",gap:20,marginTop:4}}>
            <SynthSection title="Project Overview"      text={synthesis.project_overview}/>
            <SynthSection title="Architecture Assessment" text={synthesis.architecture_assessment}/>
            <SynthSection title="Tech Debt Summary"    text={synthesis.tech_debt_summary}/>

            {synthesis.dominant_patterns?.length>0 && (
              <div>
                <p style={{fontSize:13,fontWeight:600,color:"#94a3b8",margin:"0 0 8px"}}>Dominant Patterns</p>
                <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
                  {synthesis.dominant_patterns.map((p,i)=>
                    <span key={i} style={{background:"#1e293b",color:"#a78bfa",padding:"4px 12px",borderRadius:99,fontSize:12}}>{p}</span>
                  )}
                </div>
              </div>
            )}

            {synthesis.critical_paths?.length>0 && (
              <div>
                <p style={{fontSize:13,fontWeight:600,color:"#94a3b8",margin:"0 0 8px"}}>Critical Paths</p>
                {synthesis.critical_paths.map((p,i)=>
                  <div key={i} style={{padding:"8px 12px",background:"#0f172a",borderLeft:"3px solid #3b82f6",borderRadius:"0 6px 6px 0",marginBottom:6,fontSize:13,color:"#cbd5e1"}}>{p}</div>
                )}
              </div>
            )}

            {synthesis.high_risk_areas?.length>0 && (
              <div>
                <p style={{fontSize:13,fontWeight:600,color:"#94a3b8",margin:"0 0 8px"}}>AI-Identified Risk Areas</p>
                {synthesis.high_risk_areas.map((r,i)=>
                  <div key={i} style={{padding:"8px 12px",background:"#1c0a0a",border:"1px solid #7f1d1d",borderRadius:6,marginBottom:6,fontSize:13}}>
                    <span style={{fontFamily:"monospace",color:"#f87171",marginRight:8}}>{r.id}</span>
                    <span style={{color:"#e2e8f0",fontWeight:600,marginRight:8}}>{r.entity}</span>
                    <span style={{color:"#fca5a5"}}>{r.reason}</span>
                  </div>
                )}
              </div>
            )}

            {synthesis.missing_or_unclear?.length>0 && (
              <div>
                <p style={{fontSize:13,fontWeight:600,color:"#94a3b8",margin:"0 0 8px"}}>Missing or Unclear</p>
                <ul style={{margin:0,paddingLeft:20}}>
                  {synthesis.missing_or_unclear.map((m,i)=><li key={i} style={{color:"#fbbf24",fontSize:13,marginBottom:4}}>{m}</li>)}
                </ul>
              </div>
            )}

            {synthesis.recommendations?.length>0 && (
              <div>
                <p style={{fontSize:13,fontWeight:600,color:"#94a3b8",margin:"0 0 8px"}}>Recommendations</p>
                <ol style={{margin:0,paddingLeft:20}}>
                  {synthesis.recommendations.map((r,i)=><li key={i} style={{color:"#34d399",fontSize:13,marginBottom:6}}>{r}</li>)}
                </ol>
              </div>
            )}
          </div>
        )}

        {!synthesis && !synthesisRunning && (
          <div style={{textAlign:"center",padding:"32px 0",color:"#374151"}}>
            <p style={{fontSize:28,margin:"0 0 8px"}}>🧠</p>
            <p style={{fontSize:13}}>Click Run Synthesis to generate the project-level report.</p>
          </div>
        )}
      </div>
    </div>
  );
}

function SynthSection({ title, text }) {
  if (!text) return null;
  return (
    <div>
      <p style={{fontSize:13,fontWeight:600,color:"#94a3b8",margin:"0 0 8px"}}>{title}</p>
      <p style={{fontSize:13,color:"#cbd5e1",lineHeight:1.7,margin:0,whiteSpace:"pre-wrap"}}>{text}</p>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  COLUMN DEFINITIONS
// ═══════════════════════════════════════════════════════════════
const ALL_COLUMNS = [
  {id:"#",                       label:"#"},
  {id:"ID",                      label:"Index"},
  {id:"Location",                label:"Location"},
  {id:"Entity Name",             label:"Entity"},
  {id:"Architecture Layer",      label:"Layer"},
  {id:"Summary",                 label:"Summary"},
  {id:"Notable Patterns",        label:"Patterns"},
  {id:"Complexity Score",        label:"⚡"},
  {id:"Refactoring & Tech Debt", label:"Tech Debt"},
  {id:"Relations & Dependencies",label:"Relations"},
  {id:"Status",                  label:"Status"},
  {id:"Actions",                 label:"Code"},
];

// ═══════════════════════════════════════════════════════════════
//  SETTINGS MODAL
// ═══════════════════════════════════════════════════════════════
function SettingsModal({ customPrompts, setCustomPrompts, onClose }) {
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.8)",zIndex:200,display:"flex",alignItems:"center",justifyContent:"center"}}>
      <div style={{background:"#1e293b",padding:28,borderRadius:12,width:"92%",maxWidth:860,border:"1px solid #334155",maxHeight:"92vh",overflowY:"auto"}}>
        <h2 style={{margin:"0 0 6px",color:"#f8fafc",fontSize:17}}>⚙️ AI Stage Prompts</h2>
        <p style={{fontSize:12,color:"#64748b",marginBottom:20}}>
          These are the base role descriptions for each stage. The snippet-awareness rules, prior-stage context, and JSON schema are injected automatically — you only need to adjust the AI's persona or focus here.
        </p>
        {[
          {n:1,label:"Stage 1 — Refine & Index",color:"#3b82f6"},
          {n:2,label:"Stage 2 — Architecture Understanding",color:"#10b981"},
          {n:3,label:"Stage 3 — Quality Review",color:"#8b5cf6"},
        ].map(({n,label,color})=>(
          <div key={n} style={{marginBottom:18}}>
            <label style={{color,fontWeight:700,fontSize:13,display:"block",marginBottom:6}}>{label}</label>
            <textarea value={customPrompts[`s${n}`]}
              onChange={e=>setCustomPrompts(p=>({...p,[`s${n}`]:e.target.value}))}
              style={{width:"100%",height:120,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:12,borderRadius:6,fontFamily:"monospace",fontSize:12,boxSizing:"border-box",resize:"vertical"}}/>
          </div>
        ))}
        <div style={{display:"flex",justifyContent:"flex-end",gap:10,marginTop:4}}>
          <button onClick={()=>setCustomPrompts(DEFAULT_PROMPTS)}
            style={{padding:"8px 16px",background:"transparent",color:"#ef4444",border:"1px solid #ef4444",borderRadius:6,cursor:"pointer",fontWeight:600}}>
            Reset to Default
          </button>
          <button onClick={onClose}
            style={{padding:"8px 20px",background:"#3b82f6",color:"white",border:"none",borderRadius:6,cursor:"pointer",fontWeight:700}}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  MAIN APP
// ═══════════════════════════════════════════════════════════════
export default function App() {
  const [csvData,       setCsvData]       = useState([]);
  const [results,       setResults]       = useState({});
  const [customPrompts, setCustomPrompts] = useState(DEFAULT_PROMPTS);
  const [isLoaded,      setIsLoaded]      = useState(false);
  const [activeTab,     setActiveTab]     = useState("table");

  const [config, setConfig] = useState({
    provider:"OpenAI-Compatible",
    url:"http://localhost:11434/v1/chat/completions",
    key:"", model:"llama3",
  });

  const [aiToggles, setAiToggles] = useState({
    s2Summary:true, s2Architecture:true,
    s3Complexity:true, s3Refactoring:true, s3Relations:true,
  });

  const [batchSize,    setBatchSize]    = useState(1);
  const [processRange, setProcessRange] = useState({start:1,end:""});
  const [searchText,   setSearchText]   = useState("");
  const [filterLayer,  setFilterLayer]  = useState("All");
  const [sortBy,       setSortBy]       = useState("index");
  const [groupBy,      setGroupBy]      = useState("None");

  const [phase,           setPhase]           = useState("idle");
  const [currentRowIndex, setCurrentRowIndex] = useState(-1);
  const [processingStage, setProcessingStage] = useState(0);
  const [errLog,          setErrLog]          = useState([]);

  const abortRef        = useRef(false);
  const pipelineModeRef = useRef(false);
  const fileInputRef    = useRef(null);
  const runStageLatestRef = useRef(null);

  const [availableModels,   setAvailableModels]   = useState([]);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionStatus,  setConnectionStatus]  = useState("");
  const [isSettingsOpen,    setIsSettingsOpen]    = useState(false);
  const [viewerContent,     setViewerContent]     = useState(null);

  const [visibleColumns, setVisibleColumns] = useState(
    ALL_COLUMNS.reduce((a,c)=>({...a,[c.id]:c.id!=="Notable Patterns"}),{})
  );
  
  const [expandedRows, setExpandedRows] = useState(new Set());
  const toggleRow = (idx) => {
    setExpandedRows(p => {
      const n = new Set(p);
      if(n.has(idx)) n.delete(idx); else n.add(idx);
      return n;
    });
  };
  
  const resultsRef = useRef(results);
  useEffect(() => { resultsRef.current = results; }, [results]);

  // ── Persist / restore ──────────────────────────────────────
  useEffect(()=>{
    (async()=>{
      const [sv,sr,sp,sc] = await Promise.all([
        get("indexode_csv"),get("indexode_results"),get("indexode_prompts"),get("indexode_config"),
      ]);
      if(sv) setCsvData(sv);
      if(sr) setResults(sr);
      if(sp) setCustomPrompts(sp);
      if(sc) setConfig(sc);
      setIsLoaded(true);
    })();
  },[]);

  useEffect(()=>{
    if(!isLoaded) return;
    const t = setTimeout(() => {
      set("indexode_csv",csvData); set("indexode_results",results);
      set("indexode_prompts",customPrompts); set("indexode_config",config);
    }, 500);
    return () => clearTimeout(t);
  },[csvData,results,customPrompts,config,isLoaded]);

  useEffect(()=>{
    if(csvData.length>0&&processRange.end==="") setProcessRange(p=>({...p,end:csvData.length}));
  },[csvData.length]);

  // ── Folder picker ──────────────────────────────────────────
  const handleSelectFolder = async () => {
    if(!window.showDirectoryPicker){
      setErrLog(["Browser doesn't support directory access. Use Chrome or Edge."]);
      return;
    }
    try {
      const dirHandle = await window.showDirectoryPicker();
      setPhase("scanning"); setErrLog([]);
      const files = await processDirectory(dirHandle, dirHandle.name+"/");
      const rows = [];
      const projectTag = dirHandle.name.slice(0,4).toUpperCase().replace(/[^A-Z0-9]/g,"");

      files.forEach(f=>{
        const chunks = smartSplitCode(f.content,f.name);
        if(!chunks.length) return;
        const relPath    = f.path.replace(dirHandle.name+"/","");
        const moduleName = deriveModule(relPath);
        const location   = moduleName ? `${moduleName}/${f.name}` : f.name;
        const fileTag    = f.name.replace(/\.[^/.]+$/,"").replace(/[^A-Za-z0-9]/g,"").slice(0,14);

        chunks.forEach((c,idx)=>{
          rows.push({
            "ID":                       `${projectTag}-${fileTag}-${idx+1}`,
            "Location":                 location,
            "Entity Name":              extractEntityName(c.code),
            "Architecture Layer":       inferComponentType(c.code),
            "Summary":                  "",
            "Notable Patterns":         "",
            "Complexity Score":         "",
            "Refactoring & Tech Debt":  "",
            "Relations & Dependencies": "",
            "Code Snippet":             c.code,
            "Start Line":               String(c.startLine),
            "End Line":                 String(c.endLine),
            "Chunk Info":               `Chunk ${idx+1} of ${chunks.length}`,
            "Status":                   "Pending",
          });
        });
      });

      setCsvData(rows); setResults({});
      setProcessRange({start:1,end:""});
      setPhase("idle");
    } catch(e) {
      if(e.name!=="AbortError") setErrLog([`Folder error: ${e.message}`]);
      setPhase("idle");
    }
  };

  // ── CSV import ─────────────────────────────────────────────
  const handleImportCsv = (e) => {
    const file = e.target.files[0]; if(!file) return;
    Papa.parse(file,{
      header:true, skipEmptyLines:true,
      complete:(parsed)=>{
        const rows=[]; const res={};
        parsed.data.forEach((row,i)=>{
          rows.push({
            "ID":                       row["Index"]||row["ID"]||"",
            "Location":                 row["Location"]||"",
            "Entity Name":              row["Entity Name"]||"",
            "Architecture Layer":       row["Architecture Layer"]||"",
            "Summary":                  row["Summary"]||"",
            "Notable Patterns":         row["Notable Patterns"]||"",
            "Complexity Score":         row["Complexity Score"]||"",
            "Refactoring & Tech Debt":  row["Refactoring & Tech Debt"]||"",
            "Relations & Dependencies": row["Relations & Dependencies"]||"",
            "Code Snippet":             row["Code Snippet"]||"",
            "Start Line":               row["Start Line"]||"",
            "End Line":                 row["End Line"]||"",
            "Chunk Info":               row["Chunk Info"]||"",
            "Status":                   "Pending",
          });
          const st=row["Status"]||"";
          const stage = st.includes("S3")||st.includes("Analyzed")?3:st.includes("S2")||st.includes("Understood")?2:st.includes("S1")||st.includes("Refined")?1:0;
          if(stage>0||st.includes("Skipped")){
            res[i]={skip:st.includes("Skipped"),stage,
              entity_name:row["Entity Name"],architecture_layer:row["Architecture Layer"],
              summary:row["Summary"],notable_patterns:row["Notable Patterns"],
              complexity_score:row["Complexity Score"]?Number(row["Complexity Score"]):undefined,
              complexity_reason:row["Complexity Reason"]||"",
              refactoring_tech_debt:row["Refactoring & Tech Debt"],
              relations_dependencies:row["Relations & Dependencies"],
            };
          }
        });
        setCsvData(rows); setResults(res);
        setProcessRange({start:1,end:""});
        e.target.value=null;
      },
    });
  };

  // ── Connection test ────────────────────────────────────────
  const testConnectionAndFetchModels = async () => {
    setTestingConnection(true); setConnectionStatus("Testing…");
    try {
      if(["OpenAI-Compatible","Alibaba","OpenRouter","Zenmux"].includes(config.provider)){
        const isOllama = config.url.includes(":11434")||config.url.includes("ollama");
        const base = config.url.replace(/\/(chat\/completions|v1\/chat\/completions)\/?$/,"").replace(/\/v1\/?$/,"");
        const url  = isOllama ? `${base}/api/tags` : `${base}/v1/models`;
        const res  = await fetch(url,{headers:config.key?{Authorization:`Bearer ${config.key}`}:{}});
        if(!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const models = isOllama&&data.models ? data.models.map(m=>m.name)
          : data.data ? data.data.map(m=>m.id)
          : data.models ? data.models.map(m=>m.name||m.id) : [];
        if(models.length){
          setAvailableModels(models);
          if(!models.includes(config.model)) setConfig(c=>({...c,model:models[0]}));
          setConnectionStatus(`✓ ${models.length} models`);
        } else setConnectionStatus("Connected — no model list");
      } else setConnectionStatus("✓ Settings saved");
    } catch(e){ setConnectionStatus(`✗ ${e.message}`); }
    finally { setTestingConnection(false); }
  };

  // ── Row status ─────────────────────────────────────────────
  const getRowStatus = useCallback((idx)=>{
    const res=results[idx]||{};
    if(res.skip) return "Skipped";
    if(phase.startsWith("running")&&idx>=currentRowIndex&&idx<currentRowIndex+batchSize)
      return `Processing S${processingStage}…`;
    if(res.stage===3) return "Fully Analyzed";
    if(res.stage===2) return "Understood (S2)";
    if(res.stage===1) return "Refined (S1)";
    return "Pending";
  },[results,phase,currentRowIndex,batchSize,processingStage]);

  // ── Stage runner ───────────────────────────────────────────
  const runStage = useCallback(async (stageNum)=>{
    if(!csvData.length) return;
    if(!pipelineModeRef.current){ abortRef.current=false; setPhase(`running_s${stageNum}`); }
    setProcessingStage(stageNum);

    const startIdx = Math.max(0,(parseInt(processRange.start)||1)-1);
    const endIdx   = Math.min(csvData.length,processRange.end !== "" ? parseInt(processRange.end) : csvData.length);
    if(startIdx>=endIdx){ if(!pipelineModeRef.current) setPhase("idle"); return; }

    for(let i=startIdx;i<endIdx;i+=batchSize){
      if(abortRef.current) break;
      const batchIndices=[];
      for(let j=0;j<batchSize&&i+j<endIdx;j++){
        const idx=i+j; const res=resultsRef.current[idx]||{};
        if(res.skip) continue;
        if((res.stage||0)>=stageNum) continue;
        if(!csvData[idx]?.["Code Snippet"]?.trim()) continue;
        batchIndices.push(idx);
      }
      if(!batchIndices.length) continue;
      setCurrentRowIndex(batchIndices[0]);

      const batchResults = await Promise.all(batchIndices.map(async idx=>{
        const row=csvData[idx]; const prev=resultsRef.current[idx]||{};
        for(let attempt=0;attempt<3;attempt++){
          if(abortRef.current) return null;
          try{
            const parsed=await callAI(row,prev,config,aiToggles,stageNum,customPrompts);
            if(stageNum===1&&parsed.is_valid_code===false) parsed.skip=true;
            parsed.stage=stageNum;
            return {idx,parsed};
          } catch(e){
            if(attempt===2) setErrLog(p=>[...p,`Row ${idx+1} S${stageNum}: ${e.message}`]);
            else await new Promise(r=>setTimeout(r,2200*(attempt+1)));
          }
        }
        return null;
      }));

      if(abortRef.current) break;
      setResults(prev=>{
        const next={...prev};
        batchResults.forEach(r=>{ if(r?.parsed) next[r.idx]={...(next[r.idx]||{}),...r.parsed}; });
        return next;
      });
    }

    if(!pipelineModeRef.current&&!abortRef.current){
      setPhase("idle"); setCurrentRowIndex(-1);
    }
  },[csvData,config,results,batchSize,aiToggles,processRange,customPrompts]);

  useEffect(()=>{ runStageLatestRef.current=runStage; },[runStage]);

  const runPipeline = useCallback(async()=>{
    if(!csvData.length) return;
    abortRef.current=false; pipelineModeRef.current=true;
    for(const stage of [1,2,3]){
      if(abortRef.current) break;
      setPhase(`running_s${stage}`);
      await runStageLatestRef.current(stage);
    }
    pipelineModeRef.current=false; setPhase("idle"); setCurrentRowIndex(-1);
  },[csvData.length]);

  const stop = ()=>{ abortRef.current=true; pipelineModeRef.current=false; setPhase("idle"); setCurrentRowIndex(-1); };
  const retryFailed = ()=>{ setResults(p=>{ const n={...p}; Object.keys(n).forEach(k=>{ if(!n[k].skip&&!n[k].stage) delete n[k]; }); return n; }); setErrLog([]); };

  // ── CSV export ─────────────────────────────────────────────
  const downloadCSV = useCallback(()=>{
    const rows=csvData.map((r,i)=>{
      const res=results[i]||{}; const stage=res.stage||0;
      const statusLabel=res.skip?"Skipped":stage===3?"Fully Analyzed":stage===2?"Understood (S2)":stage===1?"Refined (S1)":"Pending";
      return {
        "Index":r.ID,"Location":r.Location,
        "Entity Name":res.entity_name||r["Entity Name"]||"",
        "Architecture Layer":res.architecture_layer||r["Architecture Layer"]||"",
        "Summary":res.summary||r["Summary"]||"",
        "Notable Patterns":res.notable_patterns||r["Notable Patterns"]||"",
        "Complexity Score":res.complexity_score??r["Complexity Score"]??"",
        "Complexity Reason":res.complexity_reason||"",
        "Refactoring & Tech Debt":res.refactoring_tech_debt||r["Refactoring & Tech Debt"]||"",
        "Relations & Dependencies":res.relations_dependencies||res.relations||r["Relations & Dependencies"]||"",
        "Start Line":r["Start Line"]||"","End Line":r["End Line"]||"",
        "Chunk Info":r["Chunk Info"]||"",
        "Code Snippet":r["Code Snippet"]||"","Status":statusLabel,
      };
    });
    const blob=new Blob(["\uFEFF"+Papa.unparse(rows)],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    Object.assign(document.createElement("a"),{href:url,download:"Indexode_Export.csv"}).click();
    setTimeout(() => URL.revokeObjectURL(url), 100);
  },[csvData,results]);

  // ── Table data helpers ─────────────────────────────────────
  const displayData = useMemo(()=>{
    let items=csvData.map((row,i)=>({row,i}));
    if(searchText){
      const q=searchText.toLowerCase();
      items=items.filter(({row,i})=>{
        const res=results[i]||{};
        return [(res.entity_name||row["Entity Name"]||""),(row.Location||""),(res.summary||row.Summary||""),(row.ID||"")].some(s=>s.toLowerCase().includes(q));
      });
    }
    if(filterLayer!=="All"){
      items=items.filter(({row,i})=>{
        const layer=(results[i]||{}).architecture_layer||row["Architecture Layer"]||"";
        return layer===filterLayer;
      });
    }
    if(sortBy==="complexity") items.sort((a,b)=>(Number(results[b.i]?.complexity_score)||0)-(Number(results[a.i]?.complexity_score)||0));

    if(groupBy==="None") return [{groupName:"",rows:items}];
    const groups={};
    items.forEach(item=>{
      let key="";
      if(groupBy==="Location") key=(item.row.Location||"").split("/")[0]||"Root";
      if(groupBy==="Status") key=getRowStatus(item.i);
      if(groupBy==="Layer") key=(results[item.i]||{}).architecture_layer||item.row["Architecture Layer"]||"Unknown";
      if(!groups[key]) groups[key]=[];
      groups[key].push(item);
    });
    return Object.keys(groups).sort().map(k=>({groupName:k,rows:groups[k]}));
  }, [csvData, results, searchText, filterLayer, sortBy, groupBy, getRowStatus]);

  // ── Progress stats ─────────────────────────────────────────
  const stats = useMemo(()=>{
    let s1=0,s2=0,s3=0;
    Object.values(results).forEach(r=>{
      if(r.skip){s1++;s2++;s3++;}
      else if(r.stage>=3){s1++;s2++;s3++;}
      else if(r.stage>=2){s1++;s2++;}
      else if(r.stage>=1){s1++;}
    });
    return {s1,s2,s3};
  }, [results]);

  const visibleColsArr = useMemo(() => ALL_COLUMNS.filter(c=>visibleColumns[c.id]), [visibleColumns]);

  const isRunning=phase.startsWith("running");

  // ══════════════════════════════════════════════════════════
  //  RENDER
  // ══════════════════════════════════════════════════════════
  if(!isLoaded) return (
    <div style={{background:"#0f1117",height:"100vh",color:"#e2e8f0",display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"Inter,system-ui,sans-serif"}}>
      Loading session…
    </div>
  );

  return (
    <div style={{background:"#0f1117",minHeight:"100vh",color:"#e2e8f0",fontFamily:"Inter,system-ui,sans-serif",padding:24}}>

      {isSettingsOpen && <SettingsModal customPrompts={customPrompts} setCustomPrompts={setCustomPrompts} onClose={()=>setIsSettingsOpen(false)}/>}

      {viewerContent && (
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.88)",zIndex:100,display:"flex",alignItems:"center",justifyContent:"center"}}>
          <div style={{background:"#0f1117",padding:24,borderRadius:12,width:"93%",maxWidth:1060,border:"1px solid #334155",maxHeight:"93vh",display:"flex",flexDirection:"column"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
              <div>
                <h2 style={{margin:0,color:"#f8fafc",fontSize:14,fontFamily:"monospace"}}>{viewerContent.name}</h2>
                {viewerContent.chunkInfo && <p style={{margin:"3px 0 0",fontSize:11,color:"#475569"}}>{viewerContent.chunkInfo}</p>}
              </div>
              <button onClick={()=>setViewerContent(null)} style={{background:"transparent",border:"none",color:"#64748b",cursor:"pointer",fontSize:24,lineHeight:1}}>×</button>
            </div>
            <div style={{overflowY:"auto",flex:1,borderRadius:8}}>
              <SyntaxHighlighter language={getLanguageFromFilename(viewerContent.name)} style={vscDarkPlus}
                customStyle={{margin:0,padding:16,fontSize:13,lineHeight:1.5}} showLineNumbers>
                {viewerContent.code}
              </SyntaxHighlighter>
            </div>
          </div>
        </div>
      )}

      {/* ── Header ── */}
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-end",marginBottom:20}}>
        <div>
          <h1 style={{fontSize:26,fontWeight:800,color:"#f1f5f9",margin:0}}>
            <span style={{color:"#3b82f6"}}>Index</span>ode
          </h1>
          <p style={{color:"#64748b",marginTop:4,fontSize:13}}>
            {csvData.length>0?`${csvData.length} snippets · ${stats.s3} fully analyzed`:"Code Extractor & AI Analyzer"}
          </p>
        </div>
        <div style={{display:"flex",gap:10,alignItems:"center"}}>
          {/* Tab switcher */}
          <div style={{display:"flex",background:"#1e293b",borderRadius:7,padding:3,gap:2}}>
            {[["table","📋 Table"],["report","📊 Report"]].map(([t,l])=>(
              <button key={t} onClick={()=>setActiveTab(t)}
                style={{padding:"6px 16px",borderRadius:5,border:"none",fontWeight:600,fontSize:13,cursor:"pointer",
                  background:activeTab===t?"#3b82f6":"transparent",color:activeTab===t?"white":"#64748b"}}>
                {l}
              </button>
            ))}
          </div>
          <button onClick={()=>setIsSettingsOpen(true)}
            style={{background:"#1e293b",color:"#e2e8f0",border:"1px solid #334155",padding:"8px 14px",borderRadius:6,cursor:"pointer",fontWeight:600,fontSize:13}}>
            ⚙️
          </button>
        </div>
      </div>

      {/* ── Top panels (always visible) ── */}
      <div style={{display:"flex",gap:20,flexWrap:"wrap",marginBottom:20,alignItems:"stretch"}}>

        {/* Source & Config */}
        <div style={{flex:"1 1 320px",background:"#1e293b",padding:20,borderRadius:12,border:"1px solid #334155"}}>
          <h2 style={{fontSize:14,fontWeight:700,color:"#94a3b8",margin:"0 0 12px",textTransform:"uppercase",letterSpacing:"0.05em"}}>📂 Source & Config</h2>
          <div style={{display:"flex",gap:10,marginBottom:12}}>
            <button onClick={handleSelectFolder} disabled={isRunning||phase==="scanning"}
              style={{flex:2,padding:10,background:"#2563eb",color:"white",border:"none",borderRadius:6,fontWeight:700,fontSize:13,cursor:"pointer"}}>
              {phase==="scanning"?"Scanning…":"📁 Browse Folder"}
            </button>
            <button onClick={()=>fileInputRef.current?.click()} disabled={isRunning}
              style={{flex:1,padding:10,background:"#0f172a",color:"#e2e8f0",border:"1px solid #334155",borderRadius:6,fontWeight:600,fontSize:13,cursor:"pointer"}}>
              📥 CSV
            </button>
            <input type="file" ref={fileInputRef} accept=".csv" onChange={handleImportCsv} style={{display:"none"}}/>
          </div>

          <div style={{display:"flex",gap:8,marginBottom:8}}>
            <select value={config.provider} disabled={isRunning}
              onChange={e=>{
                const v=e.target.value;
                const D={"OpenAI-Compatible":{url:"http://localhost:11434/v1/chat/completions",model:"llama3"},
                  "Alibaba":{url:"https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",model:"qwen-plus"},
                  "OpenRouter":{url:"https://openrouter.ai/api/v1/chat/completions",model:"openai/gpt-4o"},
                  "Zenmux":{url:"https://api.zenmux.com/v1/chat/completions",model:"gpt-4o"},
                  "Gemini":{url:"https://generativelanguage.googleapis.com",model:"gemini-1.5-flash"},
                  "Anthropic":{url:"https://api.anthropic.com/v1/messages",model:"claude-3-7-sonnet-20250219"}};
                setConfig(c=>({...c,provider:v,...(D[v]||{})}));
                setAvailableModels([]); setConnectionStatus("");
              }}
              style={{flex:1,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"7px 8px",borderRadius:6,fontSize:12}}>
              <option value="OpenAI-Compatible">OpenAI-Compatible (Ollama/local)</option>
              <option value="Alibaba">Alibaba (Qwen)</option>
              <option value="OpenRouter">OpenRouter</option>
              <option value="Zenmux">Zenmux</option>
              <option value="Gemini">Gemini</option>
              <option value="Anthropic">Anthropic</option>
            </select>
            {availableModels.length>0
              ? <select value={config.model} disabled={isRunning} onChange={e=>setConfig(c=>({...c,model:e.target.value}))}
                  style={{flex:1,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"7px 8px",borderRadius:6,fontSize:12}}>
                  {availableModels.map(m=><option key={m} value={m}>{m}</option>)}
                </select>
              : <input type="text" placeholder="Model" value={config.model} disabled={isRunning}
                  onChange={e=>setConfig(c=>({...c,model:e.target.value}))}
                  style={{flex:1,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"7px 8px",borderRadius:6,fontSize:12}}/>
            }
          </div>

          <div style={{display:"flex",gap:8,marginBottom:8}}>
            <input type="text" placeholder="API URL" value={config.url} disabled={isRunning}
              onChange={e=>setConfig(c=>({...c,url:e.target.value}))}
              style={{flex:2,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"7px 8px",borderRadius:6,fontSize:12}}/>
            <input type="password" placeholder="API Key" value={config.key} disabled={isRunning}
              onChange={e=>setConfig(c=>({...c,key:e.target.value}))}
              style={{flex:1,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"7px 8px",borderRadius:6,fontSize:12}}/>
          </div>
          <div style={{fontSize:10,color:"#64748b",marginBottom:12}}>Note: API keys are stored in plaintext in your browser's IndexedDB.</div>

          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
            <button onClick={testConnectionAndFetchModels} disabled={testingConnection||isRunning}
              style={{background:"#334155",border:"none",borderRadius:4,padding:"5px 12px",color:"#f8fafc",fontSize:12,cursor:"pointer"}}>
              {testingConnection?"Testing…":"Test & List Models"}
            </button>
            {connectionStatus && <span style={{fontSize:11,color:connectionStatus.startsWith("✓")?"#34d399":"#f87171"}}>{connectionStatus}</span>}
          </div>

          <div style={{borderTop:"1px solid #334155",paddingTop:12,display:"flex",gap:14,flexWrap:"wrap",alignItems:"center"}}>
            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <label style={{fontSize:11,color:"#64748b"}}>Batch:</label>
              <input type="number" min="1" max="20" value={batchSize}
                onChange={e=>setBatchSize(parseInt(e.target.value)||1)}
                style={{width:50,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"5px 6px",borderRadius:4,textAlign:"center",fontSize:12}}/>
            </div>
            <div style={{display:"flex",alignItems:"center",gap:5}}>
              <label style={{fontSize:11,color:"#64748b"}}>Rows:</label>
              <input type="number" min="1" value={processRange.start} onChange={e=>setProcessRange(p=>({...p,start:e.target.value}))}
                style={{width:52,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"5px 6px",borderRadius:4,textAlign:"center",fontSize:12}}/>
              <span style={{color:"#475569",fontSize:11}}>→</span>
              <input type="number" min="1" value={processRange.end} onChange={e=>setProcessRange(p=>({...p,end:e.target.value}))}
                style={{width:52,background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"5px 6px",borderRadius:4,textAlign:"center",fontSize:12}}/>
            </div>
          </div>
        </div>

        {/* Pipeline */}
        <div style={{flex:"2 1 380px",background:"#111827",padding:20,borderRadius:12,border:"1px solid #1e293b",display:"flex",flexDirection:"column",gap:12}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <h2 style={{fontSize:14,fontWeight:700,color:"#94a3b8",margin:0,textTransform:"uppercase",letterSpacing:"0.05em"}}>🚀 Pipeline</h2>
            {isRunning
              ? <button onClick={stop} style={{background:"#ef4444",color:"#fff",padding:"5px 14px",borderRadius:6,border:"none",fontWeight:700,cursor:"pointer",fontSize:12}}>⏹ Stop</button>
              : <button onClick={runPipeline} disabled={!csvData.length}
                  style={{background:csvData.length?"linear-gradient(135deg,#3b82f6,#8b5cf6)":"#1e293b",
                    color:csvData.length?"white":"#475569",padding:"7px 18px",borderRadius:6,border:"none",fontWeight:700,cursor:csvData.length?"pointer":"not-allowed",fontSize:13}}>
                  ▶▶ Run Full Pipeline
                </button>
            }
          </div>

          {[
            {n:1,color:"#3b82f6",title:"Stage 1 · Refine & Index",desc:"Validates snippets, extracts entity names and snippet type.",toggles:null},
            {n:2,color:"#10b981",title:"Stage 2 · Architecture Understanding",desc:"Layer classification, summary, notable patterns, and relations.",
              toggles:[["s2Architecture","Layer"],["s2Summary","Summary"]]},
            {n:3,color:"#8b5cf6",title:"Stage 3 · Quality Review",desc:"Complexity score with reason, tech debt, full dependency map.",
              toggles:[["s3Complexity","Complexity"],["s3Refactoring","Tech Debt"],["s3Relations","Relations"]]},
          ].map(({n,color,title,desc,toggles})=>(
            <div key={n} style={{background:"#1e293b",padding:"12px 14px",borderRadius:8,display:"flex",alignItems:"flex-start",gap:12,borderLeft:`4px solid ${color}`}}>
              <div style={{flex:1}}>
                <h3 style={{margin:"0 0 2px",fontSize:13,color:"#f1f5f9"}}>{title}</h3>
                <p style={{margin:"0 0 8px",fontSize:11,color:"#64748b"}}>{desc}</p>
                {toggles && (
                  <div style={{display:"flex",gap:12,flexWrap:"wrap"}}>
                    {toggles.map(([key,label])=>(
                      <label key={key} style={{fontSize:11,display:"flex",alignItems:"center",gap:4,color:"#cbd5e1",cursor:"pointer"}}>
                        <input type="checkbox" checked={aiToggles[key]} onChange={e=>setAiToggles(t=>({...t,[key]:e.target.checked}))}/>
                        {label}
                      </label>
                    ))}
                  </div>
                )}
              </div>
              <button onClick={()=>runStage(n)} disabled={!csvData.length||isRunning}
                style={{padding:"6px 14px",borderRadius:6,border:"none",fontWeight:700,fontSize:12,cursor:csvData.length&&!isRunning?"pointer":"not-allowed",
                  background:csvData.length&&!isRunning?color:"#334155",color:"white",flexShrink:0}}>
                ▶ S{n}
              </button>
            </div>
          ))}

          {/* Progress bars */}
          <div style={{display:"flex",gap:8,marginTop:2}}>
            {[{s:stats.s1,t:csvData.length,c:"#3b82f6",l:"S1"},{s:stats.s2,t:csvData.length,c:"#10b981",l:"S2"},{s:stats.s3,t:csvData.length,c:"#8b5cf6",l:"S3"}].map(({s,t,c,l})=>(
              <div key={l} style={{flex:1}}>
                <div style={{display:"flex",justifyContent:"space-between",fontSize:10,color:"#475569",marginBottom:3}}>
                  <span>{l}</span><span>{t>0?Math.round((s/t)*100):0}%</span>
                </div>
                <div style={{height:5,background:"#1e293b",borderRadius:99}}>
                  <div style={{height:"100%",width:`${t>0?(s/t)*100:0}%`,background:c,borderRadius:99,transition:"width 0.4s"}}/>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ── Error log ── */}
      {errLog.length>0 && (
        <div style={{background:"#1c0a0a",border:"1px solid #7f1d1d",borderRadius:8,padding:12,marginBottom:14,maxHeight:120,overflowY:"auto"}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
            <p style={{color:"#fca5a5",fontWeight:700,margin:0,fontSize:12}}>Errors ({errLog.length})</p>
            <div style={{display:"flex",gap:8}}>
              <button onClick={retryFailed} style={{background:"transparent",border:"1px solid #7f1d1d",color:"#f87171",cursor:"pointer",fontSize:11,padding:"2px 8px",borderRadius:4}}>Retry Failed</button>
              <button onClick={()=>setErrLog([])} style={{background:"transparent",border:"none",color:"#991b1b",cursor:"pointer",fontSize:11}}>Clear</button>
            </div>
          </div>
          {errLog.map((e,i)=><p key={i} style={{color:"#f87171",margin:"2px 0",fontSize:11,fontFamily:"monospace"}}>{e}</p>)}
        </div>
      )}

      {/* ══════ TABLE TAB ══════ */}
      {activeTab==="table" && csvData.length>0 && (
        <ErrorBoundary>
          {/* Toolbar */}
          <div style={{background:"#111827",padding:"12px 16px",borderRadius:10,marginBottom:14,border:"1px solid #1e293b",display:"flex",flexWrap:"wrap",gap:12,alignItems:"center"}}>
            <input type="text" placeholder="Search entity, file, summary…" value={searchText}
              onChange={e=>setSearchText(e.target.value)}
              style={{flex:"1 1 180px",background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"7px 10px",borderRadius:6,fontSize:13}}/>

            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <label style={{fontSize:11,color:"#64748b"}}>Layer</label>
              <select value={filterLayer} onChange={e=>setFilterLayer(e.target.value)}
                style={{background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"6px 8px",borderRadius:4,fontSize:12}}>
                <option value="All">All</option>
                {ARCH_LAYERS.map(l=><option key={l} value={l}>{l}</option>)}
              </select>
            </div>

            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <label style={{fontSize:11,color:"#64748b"}}>Sort</label>
              <select value={sortBy} onChange={e=>setSortBy(e.target.value)}
                style={{background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"6px 8px",borderRadius:4,fontSize:12}}>
                <option value="index">Index</option>
                <option value="complexity">⚡ Complexity ↓</option>
              </select>
            </div>

            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <label style={{fontSize:11,color:"#64748b"}}>Group</label>
              <select value={groupBy} onChange={e=>setGroupBy(e.target.value)}
                style={{background:"#0f1117",border:"1px solid #334155",color:"#e2e8f0",padding:"6px 8px",borderRadius:4,fontSize:12}}>
                <option value="None">None</option>
                <option value="Location">Location</option>
                <option value="Layer">Layer</option>
                <option value="Status">Status</option>
              </select>
            </div>

            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
              {ALL_COLUMNS.map(col=>(
                <label key={col.id} style={{fontSize:11,display:"flex",alignItems:"center",gap:3,cursor:"pointer",color:"#64748b"}}>
                  <input type="checkbox" checked={!!visibleColumns[col.id]} onChange={()=>setVisibleColumns(p=>({...p,[col.id]:!p[col.id]}))}/>
                  {col.label}
                </label>
              ))}
            </div>

            <div style={{display:"flex",gap:8,marginLeft:"auto",flexShrink:0}}>
              <button onClick={downloadCSV}
                style={{padding:"7px 16px",borderRadius:6,border:"none",background:"#10b981",color:"#fff",fontWeight:700,fontSize:12,cursor:"pointer"}}>
                ⬇ Export CSV
              </button>
              <button onClick={()=>setActiveTab("report")}
                style={{padding:"7px 16px",borderRadius:6,border:"1px solid #8b5cf6",background:"transparent",color:"#a78bfa",fontWeight:700,fontSize:12,cursor:"pointer"}}>
                📊 View Report
              </button>
              <button onClick={()=>{ if(window.confirm("Clear all data?")){ setCsvData([]); setResults({}); set("indexode_csv",[]); set("indexode_results",{}); }}}
                style={{padding:"7px 14px",borderRadius:6,border:"1px solid #ef4444",background:"transparent",color:"#ef4444",fontWeight:700,fontSize:12,cursor:"pointer"}}>
                Clear
              </button>
            </div>
          </div>

          {/* Data table */}
          <div style={{overflowX:"auto",borderRadius:10,border:"1px solid #1e293b",maxHeight:"58vh"}}>
            <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
              <thead style={{position:"sticky",top:0,zIndex:10}}>
                <tr style={{background:"#0f172a"}}>
                  {visibleColsArr.map(h=>(
                    <th key={h.id} style={{padding:"9px 12px",textAlign:"left",color:"#64748b",fontWeight:600,borderBottom:"1px solid #1e293b",whiteSpace:"nowrap"}}>{h.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {displayData.map(group=>(
                  <React.Fragment key={group.groupName||"__root__"}>
                    {group.groupName && (
                      <tr>
                        <td colSpan={visibleColsArr.length}
                          style={{background:"#1e293b",color:"#f8fafc",padding:"7px 12px",fontWeight:700,fontSize:12}}>
                          {group.groupName} <span style={{fontWeight:400,color:"#64748b"}}>({group.rows.length})</span>
                        </td>
                      </tr>
                    )}
                    {group.rows.map(({row,i})=>{
                      const st=getRowStatus(i);
                      const res=results[i]||{};
                      const isProc=st.startsWith("Processing");
                      const isSkipped=st==="Skipped";
                      const c=Number(res.complexity_score);
                      return (
                        <React.Fragment key={i}>
                        <tr title={res.complexity_reason||""} onClick={() => toggleRow(i)}
                          style={{cursor:"pointer", background:isProc?"#1e1b4b":i%2===0?"#0f1117":"#111827",opacity:isSkipped?0.4:1,transition:"background 0.2s"}}>
                          {visibleColumns["#"]&&<td style={{padding:"7px 12px",color:"#374151"}}>{i+1}</td>}
                          {visibleColumns["ID"]&&<td style={{padding:"7px 12px",color:"#64748b",fontFamily:"monospace",fontSize:10}}>{row.ID}</td>}
                          {visibleColumns["Location"]&&<td style={{padding:"7px 12px",color:"#94a3b8",maxWidth:150,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{row.Location}</td>}
                          {visibleColumns["Entity Name"]&&<td style={{padding:"7px 12px",color:"#e2e8f0",fontWeight:600,maxWidth:130,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{res.entity_name||row["Entity Name"]||<span style={{color:"#374151"}}>—</span>}</td>}
                          {visibleColumns["Architecture Layer"]&&<td style={{padding:"7px 12px"}}>
                            {(res.architecture_layer||row["Architecture Layer"])
                              ? <span style={{background:"#1e293b",color:LAYER_COLORS[res.architecture_layer||row["Architecture Layer"]]||"#7dd3fc",padding:"2px 7px",borderRadius:5,fontSize:11,whiteSpace:"nowrap"}}>
                                  {res.architecture_layer||row["Architecture Layer"]}
                                </span>
                              : <span style={{color:"#374151"}}>—</span>}
                          </td>}
                          {visibleColumns["Summary"]&&<td style={{padding:"7px 12px",color:"#94a3b8",maxWidth:240,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{res.summary||row.Summary||<span style={{color:"#374151"}}>—</span>}</td>}
                          {visibleColumns["Notable Patterns"]&&<td style={{padding:"7px 12px",color:"#c4b5fd",maxWidth:160,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{res.notable_patterns||<span style={{color:"#374151"}}>—</span>}</td>}
                          {visibleColumns["Complexity Score"]&&<td style={{padding:"7px 12px",fontWeight:800,textAlign:"center",color:complexityColor(c)}}>{c||<span style={{color:"#374151"}}>—</span>}</td>}
                          {visibleColumns["Refactoring & Tech Debt"]&&<td style={{padding:"7px 12px",color:"#fca5a5",maxWidth:160,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{res.refactoring_tech_debt||<span style={{color:"#374151"}}>—</span>}</td>}
                          {visibleColumns["Relations & Dependencies"]&&<td style={{padding:"7px 12px",color:"#7dd3fc",maxWidth:160,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{res.relations_dependencies||res.relations||<span style={{color:"#374151"}}>—</span>}</td>}
                          {visibleColumns["Status"]&&<td style={{padding:"7px 12px",whiteSpace:"nowrap"}}>
                            {isProc?<span style={{color:"#a78bfa",fontSize:11}}>⏳ {st}</span>
                              :isSkipped?<span style={{color:"#475569",fontSize:11}}>⊘</span>
                              :res.stage===3?<span style={{color:"#8b5cf6",fontSize:11}}>●●● S3</span>
                              :res.stage===2?<span style={{color:"#10b981",fontSize:11}}>●● S2</span>
                              :res.stage===1?<span style={{color:"#3b82f6",fontSize:11}}>● S1</span>
                              :<span style={{color:"#374151",fontSize:11}}>○</span>}
                          </td>}
                          {visibleColumns["Actions"]&&<td style={{padding:"7px 12px"}}>
                            <button onClick={()=>setViewerContent({name:row.Location||"snippet",code:row["Code Snippet"]||"",chunkInfo:row["Chunk Info"]})}
                              style={{background:"#334155",border:"none",padding:"3px 8px",borderRadius:4,color:"#f8fafc",cursor:"pointer",fontSize:11}}>
                              👁
                            </button>
                          </td>}
                        </tr>
                        {expandedRows.has(i) && (
                          <tr style={{background:"#1e293b",borderBottom:"1px solid #0f172a"}}>
                            <td colSpan={visibleColsArr.length} style={{padding:"12px 16px"}}>
                              <div style={{display:"grid",gap:10,gridTemplateColumns:"1fr 1fr",fontSize:12,color:"#cbd5e1"}}>
                                <div><strong style={{color:"#94a3b8"}}>Summary:</strong> {res.summary||row.Summary||"—"}</div>
                                <div><strong style={{color:"#94a3b8"}}>Relations:</strong> {res.relations_dependencies||res.relations||"—"}</div>
                                <div><strong style={{color:"#94a3b8"}}>Tech Debt:</strong> {res.refactoring_tech_debt||"—"}</div>
                                <div><strong style={{color:"#94a3b8"}}>Complexity Reason:</strong> {res.complexity_reason||"—"}</div>
                              </div>
                            </td>
                          </tr>
                        )}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </ErrorBoundary>
      )}

      {/* ══════ REPORT TAB ══════ */}
      {activeTab==="report" && (
        <ErrorBoundary>
        <ReportView csvData={csvData} results={results} config={config}
          customPrompts={customPrompts} aiToggles={aiToggles} isRunning={isRunning}/>
        </ErrorBoundary>
      )}

      {/* Empty state */}
      {csvData.length===0&&isLoaded && (
        <div style={{textAlign:"center",padding:"60px 24px",color:"#374151"}}>
          <p style={{fontSize:40,margin:"0 0 12px"}}>📂</p>
          <p style={{fontSize:15,fontWeight:600,color:"#475569",margin:"0 0 6px"}}>No code loaded yet</p>
          <p style={{fontSize:13}}>Browse a project folder or import a previous CSV export to get started.</p>
        </div>
      )}
    </div>
  );
}
