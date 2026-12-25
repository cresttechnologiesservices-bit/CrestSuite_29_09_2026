import { useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import * as XLSX from "xlsx";
import { api } from "../../api/client";
import { confirmDialog } from "../ui/notify";

type AssigneeWarning = { name: string; kind: "unknown" | "no_access" };

export function TasksTab({ projectId, project }: { projectId: string; project: any }) {
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState("active");
  const [search, setSearch] = useState("");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("asc");
  const [newTask, setNewTask] = useState("");
  const [error, setError] = useState("");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [assigneesFor, setAssigneesFor] = useState<string | null>(null);
  // Proper edit dialog (instead of a browser prompt)
  const [editTask, setEditTask] = useState<any | null>(null);
  const [editName, setEditName] = useState("");
  const [editStatus, setEditStatus] = useState("active");
  const [billablePromptTask, setBillablePromptTask] = useState<any | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBillablePrompt, setBulkBillablePrompt] = useState<boolean | null>(null); // target billable value
  const [importOpen, setImportOpen] = useState(false);
  const [importRows, setImportRows] = useState<{ name: string; assignees: string; billable: boolean; warnings: AssigneeWarning[] }[]>([]);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importError, setImportError] = useState("");
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [selectedSheet, setSelectedSheet] = useState("");
  const [missingNameCount, setMissingNameCount] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const members: any[] = project.members ?? [];

  const { data: allUsers = [] } = useQuery<{ id: string; name: string; email: string }[]>({
    queryKey: ["project-meta-users"],
    queryFn: async () => (await api.get("/projects/meta/users")).data,
    enabled: importOpen,
  });

  const validateAssignees = (raw: string): { valid: string; warnings: AssigneeWarning[] } => {
    if (!raw.trim()) return { valid: "", warnings: [] };
    const names = raw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    const validNames: string[] = [];
    const warnings: AssigneeWarning[] = [];
    for (const n of names) {
      const sysUser = allUsers.find((u) => u.name.toLowerCase() === n.toLowerCase() || u.email.toLowerCase() === n.toLowerCase());
      if (!sysUser) {
        warnings.push({ name: n, kind: "unknown" });
      } else if (!members.some((m) => m.user?.id === sysUser.id)) {
        warnings.push({ name: n, kind: "no_access" });
      } else {
        validNames.push(sysUser.name);
      }
    }
    return { valid: validNames.join(", "), warnings };
  };

  const { data: tasks = [], isLoading } = useQuery({
    
    queryKey: ["project-tasks", projectId, statusFilter, search, sortOrder],
    queryFn: async () =>
      (
        await api.get(`/projects/${projectId}/tasks`, {
          params: { status: statusFilter, search, sort_order: sortOrder },
        })
      ).data,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["project-tasks", projectId] });

  const addMutation = useMutation({
    mutationFn: async (name: string) => {
      await api.post(`/projects/${projectId}/tasks`, { name });
    },
    onSuccess: () => {
      invalidate();
      setNewTask("");
      setError("");
    },
    onError: (e: any) => {
      setError(e?.response?.status === 409 ? "A task with that name already exists in this project" : "Failed to add task");
    },
  });

  const updateMutation = useMutation({
    mutationFn: async ({ taskId, data }: { taskId: string; data: any }) => {
      await api.patch(`/projects/${projectId}/tasks/${taskId}`, data);
    },
    onSuccess: invalidate,
    onError: (e: any) => {
      setError(e?.response?.status === 409 ? "A task with that name already exists in this project" : "Failed to update task");
    },
  });

  const applyBillableMutation = useMutation({
    mutationFn: async (taskId: string) =>
      (await api.post(`/projects/${projectId}/tasks/${taskId}/apply-billable`)).data,
    onSuccess: (data: any) => {
      setError("");
      alert(`Done — ${data.updated} time ${data.updated === 1 ? "entry" : "entries"} set to ${data.billable ? "billable" : "non-billable"}.`);
    },
    onError: () => setError("Failed to apply billable to entries"),
  });

  const bulkApplyBillableMutation = useMutation({
    mutationFn: async ({ ids, billable, applyToEntries }: { ids: string[]; billable: boolean; applyToEntries: boolean }) => {
      await Promise.all(ids.map((id) => api.patch(`/projects/${projectId}/tasks/${id}`, { billable })));
      if (applyToEntries) await Promise.all(ids.map((id) => api.post(`/projects/${projectId}/tasks/${id}/apply-billable`)));
    },
    onSuccess: () => { invalidate(); setSelectedIds(new Set()); },
    onError: () => setError("Failed to apply billable to selected tasks"),
  });

  const deleteMutation = useMutation({
    mutationFn: async (taskId: string) => {
      await api.delete(`/projects/${projectId}/tasks/${taskId}`);
    },
    onSuccess: invalidate,
  });

  const assigneeNames = (t: any) => {
    const ids: string[] = Array.isArray(t.assignees) ? t.assignees : [];
    if (ids.length === 0) return "Anyone";
    const names = ids
      .map((id) => members.find((m) => m.user?.id === id)?.user?.name)
      .filter((name): name is string => Boolean(name));
    return names.length > 0 ? names.join(", ") : "Anyone";
  };

  const parseSheet = (wb: XLSX.WorkBook, sheetName: string) => {
    const ws = wb.Sheets[sheetName];
    // Read as raw 2-D array — handles any starting cell (A1, B2, C3, etc.)
    const raw: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", blankrows: false });
    let headerRowIdx = -1;
    let nameColIdx = -1, assigneesColIdx = -1, billableColIdx = -1;
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i].map((c: any) => String(c ?? "").trim().toLowerCase());
      const ni = row.findIndex((h) => h === "task name" || h === "name" || h === "task");
      if (ni >= 0) {
        headerRowIdx = i;
        nameColIdx = ni;
        assigneesColIdx = row.findIndex((h) => h === "assignees" || h === "assignee");
        billableColIdx = row.findIndex((h) => h === "billable");
        break;
      }
    }
    if (headerRowIdx < 0) {
      setImportError("No 'Task Name' or 'Name' column found in the file.");
      setImportRows([]);
      return;
    }
    // Build rows directly from the raw array using column indices — no re-parse needed
    const allRows = raw.slice(headerRowIdx + 1).map((row) => {
      const name = String(row[nameColIdx] ?? "").trim();
      const assigneesRaw = assigneesColIdx >= 0 ? String(row[assigneesColIdx] ?? "").trim() : "";
      const { valid: assignees, warnings } = validateAssignees(assigneesRaw);
      const billableRaw = billableColIdx >= 0 ? row[billableColIdx] : undefined;
      const billable = billableRaw !== undefined && billableRaw !== ""
        ? (typeof billableRaw === "boolean" ? billableRaw : String(billableRaw).toLowerCase() === "true" || billableRaw === 1)
        : (project.billableDefault ?? true);
      return { name, assignees, billable, warnings };
    });
    setMissingNameCount(allRows.filter((r) => !r.name).length);
    setImportRows(allRows.filter((r) => r.name));
  };

  const parseFileForPreview = (file: File) => {
    setImportError("");
    setImportFile(file);
    setSheetNames([]);
    setSelectedSheet("");
    setImportRows([]);
    setMissingNameCount(0);
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = e.target?.result;
        if (file.name.endsWith(".json")) {
          const arr = JSON.parse(data as string);
          const allRows = (Array.isArray(arr) ? arr : arr.tasks ?? []).map((r: any) => {
            const assigneesRaw = Array.isArray(r.assignees) ? r.assignees.join(", ") : String(r.assignees ?? "");
            const { valid: assignees, warnings } = validateAssignees(assigneesRaw);
            return {
              name: String(r.name ?? r.Name ?? "").trim(),
              assignees,
              billable: r.billable !== undefined ? Boolean(r.billable) : (project.billableDefault ?? true),
              warnings,
            };
          });
          setMissingNameCount(allRows.filter((r: any) => !r.name).length);
          setImportRows(allRows.filter((r: any) => r.name));
        } else {
          const wb = XLSX.read(data, { type: "array" });
          if (wb.SheetNames.length > 1) {
            // Multiple sheets — let user pick first
            setSheetNames(wb.SheetNames);
            setSelectedSheet(wb.SheetNames[0]);
            parseSheet(wb, wb.SheetNames[0]);
          } else {
            parseSheet(wb, wb.SheetNames[0]);
          }
        }
      } catch {
        setImportError("Could not parse file. Ensure it is a valid Excel (.xlsx) or JSON file.");
        setImportRows([]);
      }
    };
    if (file.name.endsWith(".json")) reader.readAsText(file);
    else reader.readAsArrayBuffer(file);
  };

  const onSheetChange = (sheetName: string) => {
    setSelectedSheet(sheetName);
    setImportRows([]);
    setMissingNameCount(0);
    if (!importFile) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const wb = XLSX.read(e.target?.result, { type: "array" });
        parseSheet(wb, sheetName);
      } catch {
        setImportError("Could not parse sheet.");
      }
    };
    reader.readAsArrayBuffer(importFile);
  };

  const importMutation = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      if (selectedSheet) form.append("sheet", selectedSheet);
      return (await api.post(`/projects/${projectId}/tasks/import`, form, { headers: { "Content-Type": "multipart/form-data" } })).data;
    },
    onSuccess: (data: any) => {
      invalidate();
      setImportOpen(false);
      setImportRows([]);
      setImportFile(null);
      const msg = `Imported ${data.created} task${data.created !== 1 ? "s" : ""}${data.skipped?.length ? `. Skipped (duplicate): ${data.skipped.join(", ")}` : ""}.`;
      alert(msg);
    },
    onError: (e: any) => {
      const code = e?.response?.data?.error;
      setImportError(
        code === "missing_name_column" ? "No 'Task Name' or 'Name' column found in the file."
        : code === "no_valid_rows" ? "No valid task rows found in the file."
        : "Import failed. Please check the file format."
      );
    },
  });

  const toggleAssignee = (t: any, userId: string) => {
    const ids: string[] = Array.isArray(t.assignees) ? [...t.assignees] : [];
    const next = ids.includes(userId) ? ids.filter((id) => id !== userId) : [...ids, userId];
    updateMutation.mutate({ taskId: t.id, data: { assignees: next } });
  };

  return (
    <div
      onClick={() => {
        setMenuFor(null);
        setAssigneesFor(null);
      }}
    >
      {selectedIds.size > 0 && (
        <div className="flex items-center gap-3 mb-3 px-3 py-2 bg-indigo-50 border border-indigo-200 rounded-lg">
          <span className="text-sm text-indigo-700 font-medium">{selectedIds.size} task{selectedIds.size > 1 ? "s" : ""} selected</span>
          <button
            onClick={(e) => { e.stopPropagation(); setBulkBillablePrompt(true); }}
            className="px-3 py-1 text-xs bg-emerald-600 text-white rounded hover:bg-emerald-700"
          >
            Set Billable
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); setBulkBillablePrompt(false); }}
            className="px-3 py-1 text-xs bg-slate-500 text-white rounded hover:bg-slate-600"
          >
            Set Non-Billable
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); setSelectedIds(new Set()); }}
            className="ml-auto text-xs text-slate-500 hover:text-slate-700"
          >
            Clear
          </button>
        </div>
      )}
      <div className="flex gap-3 mb-4 flex-wrap">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-3 py-2 border rounded text-sm"
        >
          <option value="active">Show active</option>
          <option value="done">Show done</option>
          <option value="all">Show all</option>
        </select>
        <div className="relative flex-1 min-w-[180px]">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">🔍</span>
          <input
            type="text"
            placeholder="Search by name"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-3 py-2 border rounded text-sm"
          />
        </div>
        <input
          type="text"
          placeholder="Add new Task"
          value={newTask}
          onChange={(e) => setNewTask(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && newTask.trim()) addMutation.mutate(newTask.trim());
          }}
          className="px-3 py-2 border rounded text-sm"
        />
        <button
          onClick={() => addMutation.mutate(newTask.trim())}
          disabled={!newTask.trim() || addMutation.isPending}
          className="px-4 py-2 bg-indigo-600 text-white rounded text-sm hover:bg-indigo-700 disabled:opacity-50"
        >
          ADD
        </button>
        <button
          onClick={() => { setImportOpen(true); setImportRows([]); setImportFile(null); setImportError(""); }}
          className="px-4 py-2 bg-white border border-slate-300 text-slate-700 rounded text-sm hover:bg-slate-50 flex items-center gap-1"
        >
          ⬆ Import
        </button>
      </div>

      {error && (
        <div className="mb-4 px-4 py-2 bg-red-50 border border-red-200 text-red-700 rounded text-sm flex justify-between">
          <span>{error}</span>
          <button onClick={() => setError("")} className="font-bold">×</button>
        </div>
      )}

      <div className="bg-white rounded-lg shadow">
        <table className="w-full">
          <thead className="bg-slate-50 border-b">
            <tr>
              <th className="px-4 py-3 w-8">
                <input
                  type="checkbox"
                  checked={tasks.length > 0 && selectedIds.size === tasks.length}
                  ref={(el) => { if (el) el.indeterminate = selectedIds.size > 0 && selectedIds.size < tasks.length; }}
                  onChange={(e) => setSelectedIds(e.target.checked ? new Set(tasks.map((t: any) => t.id)) : new Set())}
                  onClick={(e) => e.stopPropagation()}
                />
              </th>
              <th
                className="text-left px-4 py-3 text-sm font-semibold cursor-pointer select-none hover:text-indigo-600"
                onClick={() => setSortOrder(sortOrder === "asc" ? "desc" : "asc")}
              >
                NAME {sortOrder === "asc" ? "▲" : "▼"}
              </th>
              <th className="text-left px-4 py-3 text-sm font-semibold">ASSIGNEES</th>
              <th className="text-center px-4 py-3 text-sm font-semibold">BILLABLE</th>
              <th className="px-4 py-3 w-16"></th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr><td colSpan={5} className="text-center py-10 text-slate-500">Loading...</td></tr>
            ) : tasks.length === 0 ? (
              <tr><td colSpan={5} className="text-center py-10 text-slate-500">No tasks found</td></tr>
            ) : (
              tasks.map((t: any) => (
                <tr key={t.id} className={`border-b hover:bg-slate-50 ${selectedIds.has(t.id) ? "bg-indigo-50" : ""}`}>
                  <td className="px-4 py-3 w-8">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(t.id)}
                      onChange={(e) => {
                        const next = new Set(selectedIds);
                        e.target.checked ? next.add(t.id) : next.delete(t.id);
                        setSelectedIds(next);
                      }}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </td>
                  <td className="px-4 py-3">
                    <span className={t.status === "done" ? "line-through text-slate-400" : "font-medium"}>
                      {t.name}
                    </span>
                  </td>
                  <td className="px-4 py-3 relative">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setAssigneesFor(assigneesFor === t.id ? null : t.id);
                      }}
                      title={assigneeNames(t)}
                      className="px-2 py-1 text-xs bg-slate-100 rounded hover:bg-slate-200 max-w-[240px] truncate"
                    >
                      {assigneeNames(t)} ▾
                    </button>
                    {assigneesFor === t.id && (
                      <div
                        className="absolute left-4 top-11 z-10 bg-white border rounded shadow-lg w-56 p-2 text-sm"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {members.length === 0 ? (
                          <div className="px-2 py-1.5 text-slate-500">
                            No members on this project. Add members in the Access tab.
                          </div>
                        ) : (
                          <>
                            <button
                              onClick={() => updateMutation.mutate({ taskId: t.id, data: { assignees: [] } })}
                              className="block w-full text-left px-2 py-1.5 hover:bg-slate-50"
                            >
                              Anyone
                            </button>
                            {members.map((m) => (
                              <label key={m.user.id} className="flex items-center gap-2 px-2 py-1.5 hover:bg-slate-50">
                                <input
                                  type="checkbox"
                                  checked={Array.isArray(t.assignees) && t.assignees.includes(m.user.id)}
                                  onChange={() => toggleAssignee(t, m.user.id)}
                                />
                                {m.user.name}
                              </label>
                            ))}
                          </>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-center">
                    <button
                      title={t.billable ? "Billable — click to set non-billable" : "Non-billable — click to set billable"}
                      onClick={(e) => { e.stopPropagation(); setBillablePromptTask(t); }}
                      className={`font-semibold px-2 py-0.5 rounded hover:bg-slate-100 text-base ${
                        t.billable ? "text-emerald-600" : "text-slate-300"
                      }`}
                    >
                      $
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <div className="relative flex justify-end">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenuFor(menuFor === t.id ? null : t.id);
                        }}
                        className="p-1 text-slate-500 hover:text-slate-800 rounded hover:bg-slate-100"
                      >
                        ⋮
                      </button>
                      {menuFor === t.id && (
                        <div
                          className="absolute right-0 top-8 z-10 bg-white border rounded shadow-lg w-40 py-1 text-sm"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            onClick={() => {
                              setEditTask(t);
                              setEditName(t.name);
                              setEditStatus(t.status);
                              setMenuFor(null);
                            }}
                            className="block w-full text-left px-3 py-1.5 hover:bg-slate-50"
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => {
                              updateMutation.mutate({
                                taskId: t.id,
                                data: { status: t.status === "done" ? "active" : "done" },
                              });
                              setMenuFor(null);
                            }}
                            className="block w-full text-left px-3 py-1.5 hover:bg-slate-50"
                          >
                            {t.status === "done" ? "Mark active" : "Mark done"}
                          </button>
                          <button
                            onClick={async () => {
                              setMenuFor(null);
                              if (await confirmDialog({ title: "Delete task", message: `Delete task "${t.name}"?`, confirmLabel: "Delete", danger: true })) deleteMutation.mutate(t.id);
                            }}
                            className="block w-full text-left px-3 py-1.5 text-red-600 hover:bg-red-50"
                          >
                            Delete
                          </button>

                        </div>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Bulk billable popup */}
      {bulkBillablePrompt !== null && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
          onClick={() => setBulkBillablePrompt(null)}
        >
          <div
            className="bg-white rounded-lg shadow-xl max-w-sm w-full mx-4 p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold mb-2">Change billable status</h3>
            <p className="text-sm text-slate-600 mb-5">
              Set <span className="font-medium">{selectedIds.size} task{selectedIds.size > 1 ? "s" : ""}</span> to{" "}
              <span className="font-medium">{bulkBillablePrompt ? "billable" : "non-billable"}</span>.
              How should this apply?
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => {
                  const ids = Array.from(selectedIds);
                  const billable = bulkBillablePrompt!;
                  setBulkBillablePrompt(null);
                  bulkApplyBillableMutation.mutate({ ids, billable, applyToEntries: true });
                }}
                className="w-full px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 text-sm"
              >
                Apply to all existing entries
              </button>
              <button
                onClick={() => {
                  const ids = Array.from(selectedIds);
                  const billable = bulkBillablePrompt!;
                  setBulkBillablePrompt(null);
                  bulkApplyBillableMutation.mutate({ ids, billable, applyToEntries: false });
                }}
                className="w-full px-4 py-2 bg-indigo-600 text-white rounded hover:bg-indigo-700 text-sm"
              >
                Apply to new entries only
              </button>
              <button
                onClick={() => setBulkBillablePrompt(null)}
                className="w-full px-4 py-2 bg-white border border-slate-300 rounded hover:bg-slate-50 text-sm text-slate-600"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Billable apply popup */}
      {billablePromptTask && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
          onClick={() => setBillablePromptTask(null)}
        >
          <div
            className="bg-white rounded-lg shadow-xl max-w-sm w-full mx-4 p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold mb-2">Change billable status</h3>
            <p className="text-sm text-slate-600 mb-5">
              Set <span className="font-medium">{billablePromptTask.name}</span> to{" "}
              <span className="font-medium">{billablePromptTask.billable ? "non-billable" : "billable"}</span>.
              How should this apply?
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={async () => {
                  const t = billablePromptTask;
                  setBillablePromptTask(null);
                  await updateMutation.mutateAsync({ taskId: t.id, data: { billable: !t.billable } });
                  applyBillableMutation.mutate(t.id);
                }}
                className="w-full px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 text-sm"
              >
                Apply to all existing entries
              </button>
              <button
                onClick={async () => {
                  const t = billablePromptTask;
                  setBillablePromptTask(null);
                  await updateMutation.mutateAsync({ taskId: t.id, data: { billable: !t.billable } });
                  queryClient.invalidateQueries({ queryKey: ["project-tasks", projectId] });
                }}
                className="w-full px-4 py-2 bg-indigo-600 text-white rounded hover:bg-indigo-700 text-sm"
              >
                Apply to new entries only
              </button>
              <button
                onClick={() => setBillablePromptTask(null)}
                className="w-full px-4 py-2 bg-white border border-slate-300 rounded hover:bg-slate-50 text-sm text-slate-600"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Import tasks modal */}
      {importOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50" onClick={() => setImportOpen(false)}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl mx-4 p-6 max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold mb-1">Import Tasks</h3>
            <p className="text-sm text-slate-500 mb-4">
              Upload an <strong>.xlsx</strong> or <strong>.json</strong> file. Required column: <code>Task Name</code> (or <code>Name</code>).
              Optional: <code>Assignees</code> (comma-separated names/emails), <code>Billable</code> (true/false).
            </p>

            <div
              className="border-2 border-dashed border-slate-300 rounded-lg p-6 text-center cursor-pointer hover:border-indigo-400 mb-4"
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) parseFileForPreview(f); }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.json"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) parseFileForPreview(f); e.target.value = ""; }}
              />
              {importFile ? (
                <span className="text-sm text-slate-700">📄 {importFile.name} — {importRows.length} row{importRows.length !== 1 ? "s" : ""} found</span>
              ) : (
                <span className="text-sm text-slate-400">Click or drag &amp; drop an .xlsx or .json file here</span>
              )}
            </div>

            {/* Sheet picker — only shown for multi-sheet Excel files */}
            {sheetNames.length > 1 && (
              <div className="mb-4 flex items-center gap-3">
                <label className="text-sm font-medium text-slate-700 whitespace-nowrap">Select sheet:</label>
                <div className="flex flex-wrap gap-2">
                  {sheetNames.map((s) => (
                    <button
                      key={s}
                      onClick={() => onSheetChange(s)}
                      className={`px-3 py-1 rounded text-sm border ${
                        selectedSheet === s
                          ? "bg-indigo-600 text-white border-indigo-600"
                          : "bg-white text-slate-700 border-slate-300 hover:bg-slate-50"
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Missing task name warning */}
            {missingNameCount > 0 && (
              <div className="mb-4 px-4 py-3 bg-amber-50 border border-amber-300 rounded-lg">
                <p className="text-sm text-amber-800 font-medium mb-1">⚠️ {missingNameCount} row{missingNameCount > 1 ? "s are" : " is"} missing a Task Name and will be skipped.</p>
                <p className="text-xs text-amber-700">You can upload the {importRows.length} valid row{importRows.length !== 1 ? "s" : ""} anyway, or cancel to fix the file first.</p>
              </div>
            )}

            {importError && (
              <div className="mb-3 px-3 py-2 bg-red-50 border border-red-200 text-red-700 rounded text-sm">{importError}</div>
            )}

            {importRows.length > 0 && (
              <div className="flex-1 overflow-auto border rounded mb-4">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-semibold">Task Name</th>
                      <th className="text-left px-3 py-2 font-semibold">Assignees <span className="font-normal text-slate-400">(Optional)</span></th>
                      <th className="text-center px-3 py-2 font-semibold">Billable</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importRows.map((r, i) => (
                      <tr key={i} className="border-b hover:bg-slate-50">
                        <td className="px-3 py-2">{r.name}</td>
                        <td className="px-3 py-2">
                          {r.assignees
                            ? <span className="text-slate-700">{r.assignees}</span>
                            : <span className="italic text-slate-400">Anyone</span>}
                          {r.warnings.length > 0 && (
                            <div className="mt-1 space-y-0.5">
                              {r.warnings.map((w, wi) => (
                                <p key={wi} className="text-xs text-amber-700 flex items-start gap-1">
                                  <span className="mt-0.5">⚠</span>
                                  {w.kind === "unknown"
                                    ? <><strong>{w.name}</strong>: Unknown user — not available in User Management. Please verify the username and try again.</>
                                    : <><strong>{w.name}</strong>: This user does not have access to this project. Add them in the Access tab first.</>
                                  }
                                </p>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-center">
                          <button
                            onClick={() => setImportRows(importRows.map((row, j) => j === i ? { ...row, billable: !row.billable } : row))}
                            className={`font-semibold px-2 py-0.5 rounded text-base ${r.billable ? "text-emerald-600 hover:bg-slate-100" : "text-slate-300 hover:bg-slate-100"}`}
                            title={r.billable ? "Billable — click to toggle" : "Non-billable — click to toggle"}
                          >
                            $
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex justify-end gap-2 mt-auto">
              <button
                onClick={() => { setImportOpen(false); setImportRows([]); setImportFile(null); setSheetNames([]); setSelectedSheet(""); setMissingNameCount(0); setImportError(""); setImportFile(null); }}
                className="px-4 py-2 border border-slate-300 rounded hover:bg-slate-50 text-sm"
              >
                Cancel
              </button>
              <button
                disabled={importRows.length === 0 || !importFile || importMutation.isPending}
                onClick={() => importFile && importMutation.mutate(importFile)}
                className="px-4 py-2 bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50 text-sm"
              >
                {importMutation.isPending ? "Importing…" : `Import ${importRows.length} task${importRows.length !== 1 ? "s" : ""}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit task dialog */}
      {editTask && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full mx-4 p-6">
            <h3 className="text-lg font-semibold mb-4">Edit task</h3>
            <label className="block text-sm text-slate-600 mb-1">Task name</label>
            <input
              type="text"
              value={editName}
              autoFocus
              onChange={(e) => setEditName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && editName.trim()) {
                  updateMutation.mutate({
                    taskId: editTask.id,
                    data: { name: editName.trim(), status: editStatus },
                  });
                  setEditTask(null);
                }
                if (e.key === "Escape") setEditTask(null);
              }}
              className="w-full px-3 py-2 border rounded text-sm mb-4"
            />
            <label className="block text-sm text-slate-600 mb-1">Status</label>
            <select
              value={editStatus}
              onChange={(e) => setEditStatus(e.target.value)}
              className="w-full px-3 py-2 border rounded text-sm mb-6"
            >
              <option value="active">Active</option>
              <option value="done">Done</option>
            </select>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setEditTask(null)}
                className="px-4 py-2 border border-slate-300 rounded hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                disabled={!editName.trim() || updateMutation.isPending}
                onClick={() => {
                  updateMutation.mutate({
                    taskId: editTask.id,
                    data: { name: editName.trim(), status: editStatus },
                  });
                  setEditTask(null);
                }}
                className="px-4 py-2 bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
