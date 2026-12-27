// The dashboard's sign-in script (plugins/dashboard-auth-edgecity/__init__.py `_LOGIN_SCRIPT`), run as shipped against a
// stand-in page. No network, no Hermes. Run with: bun test scripts/tests/dashboard-login-script.test.ts
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const plugin = readFileSync(join(import.meta.dir, "..", "..", "plugins/dashboard-auth-edgecity/__init__.py"), "utf8");
const script = plugin.split('_LOGIN_SCRIPT = """')[1].split("<script>")[1].split("</script>")[0];

function page(answers: number[]) {
  const node = (value = "") => {
    const on: Record<string, (event?: unknown) => void> = {};
    return {
      value, on, style: {}, hidden: false, required: false, disabled: false, textContent: "", focus() {},
      closest: () => node(), querySelector: () => node(),
      addEventListener(name: string, run: (event?: unknown) => void) { on[name] = run; },
    };
  };
  const email = node("invented@example.org"), code = node(), error = node(), button = node(), back = node(), subtitle = node();
  const sent: Record<string, string>[] = [];
  let submit = (_event: unknown) => {};
  let asked = 0;
  const form = {
    getAttribute: () => "edgecity",
    addEventListener: (_name: string, run: typeof submit) => { submit = run; },
    reportValidity: () => { asked += 1; return false; },
    querySelector: (q: string) =>
      q.includes("username") ? email : q.includes("password") ? code : q.includes("form-error") ? error
        : q.includes("submit") ? button : q.includes("back-email") ? back : null,
  };
  const window = { location: { to: "", assign(url: string) { this.to = url; } } };
  const document = { querySelector: (q: string) => (q === ".subtitle" ? subtitle : node()), querySelectorAll: () => [form] };
  const fetch = async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    const status = answers.shift() ?? 500;
    return { ok: status === 200, status, json: async () => ({ next: "/chat" }) };
  };
  new Function("document", "fetch", "window", script)(document, fetch, window);
  const press = async () => {
    submit({ preventDefault() {}, stopImmediatePropagation() {} });
    await new Promise((done) => setTimeout(done, 5));
  };
  return { email, code, error, button, back, subtitle, sent, window, press, asked: () => asked };
}

test("Verify with nothing but spaces in the code box sends nothing", async () => {
  const p = page([401, 401]);
  await p.press();
  expect(p.sent.map((s) => s.password)).toEqual([""]);
  expect(p.subtitle.textContent).toContain("invented@example.org");
  expect(p.code.required).toBe(true);
  for (const typed of [" ", "", " \t "]) {
    p.code.value = typed;
    await p.press();
    expect(p.sent.length).toBe(1);
    expect(p.code.value).toBe("");
    expect(p.error.textContent).toBe("");
    expect(p.button.disabled).toBe(false);
  }
  expect(p.asked()).toBe(3);
});

test("a code is sent without the spaces around it, and a wrong one says so", async () => {
  const p = page([401, 401, 200]);
  await p.press();
  p.code.value = " 111111 ";
  await p.press();
  expect(p.sent[1].password).toBe("111111");
  expect(p.error.textContent).toBe("Invalid email or code.");
  p.code.value = "222222";
  await p.press();
  expect(p.window.location.to).toBe("/chat");
});

test("Use a different email goes back, and Sign in there sends a new code", async () => {
  const p = page([401, 401]);
  await p.press();
  p.code.value = " ";
  p.back.on.click();
  expect(p.code.required).toBe(false);
  await p.press();
  expect(p.sent.map((s) => s.password)).toEqual(["", ""]);
  expect(p.code.required).toBe(true);
});
