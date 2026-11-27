// SDLC P8-R21 — hr_employee_resolve also returns the HR employee id.
//
// SDLC excludes unavailable people from reviewer recommendations. TruGit names reviewer candidates by their RBAC
// user id, while HR leave (hr_leave_month_overview) and on-call (hr_oncall_list) are keyed by the HR employee id.
// hr_employee_resolve already maps userId -> person for cross-service callers; it now carries employeeId as well,
// so the caller never has to guess the mapping. Additive only: every earlier field stays, nothing sensitive is added.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = readFileSync(path.join(root, 'src/mcp/tools/employeeTools.js'), 'utf8');
const tool = source.slice(source.indexOf('"hr_employee_resolve"'), source.indexOf('"hr_employee_resolve"') + 3000);

describe('SDLC P8-R21 hr_employee_resolve carries the employee id', () => {
  test('the employee id is selected and returned per user id', () => {
    expect(tool).toMatch(/select: \{\s+id: true,\s+userId: true,/);
    expect(tool).toContain('employeeId: r.id,');
  });

  test('the earlier fields are unchanged and nothing sensitive is selected', () => {
    for (const f of ['firstName,', 'lastName,', 'email: r.work_email || r.email || null,', 'displayName:']) expect(tool).toContain(f);
    const select = tool.slice(tool.indexOf('select: {'), tool.indexOf('},', tool.indexOf('select: {')));
    for (const f of ['phone', 'cnic', 'bank', 'salary', 'compensation']) expect(select.toLowerCase()).not.toContain(f);
  });
});
