const base = process.env.BASE || "http://127.0.0.1:8787"
const project = process.argv[2] || "demo-app"
const prompt = process.argv[3] || "只读探针：不要创建/修改/删除任何文件，只回复你这个任务关联的项目文件夹绝对路径。"
const r = await fetch(`${base}/v1/local/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ project, model: "auto", messages: [{ role: "user", content: prompt }] }),
})
console.log("status:", r.status)
const j = await r.json()
console.log(JSON.stringify(j.choices?.[0]?.message ?? j, null, 2))
