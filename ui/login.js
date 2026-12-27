// Sends the password and opens the rooms page.
const field = document.getElementById("password");
const problem = document.getElementById("problem");

document.getElementById("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  problem.textContent = "";
  try {
    const answer = await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: field.value }) });
    if (answer.ok) return location.replace("/");
    const { message } = await answer.json();
    problem.textContent = `${message[0].toUpperCase()}${message.slice(1)}.`;
  } catch {
    problem.textContent = "The gateway does not answer.";
  }
  field.select();
});
