import type { FC } from 'hono/jsx';
import type { Me } from '@idlehand/shared';
import { Layout } from './Layout.tsx';

export const Data: FC<{ me: Me | null }> = ({ me }) => (
  <Layout me={me} title="What we store">
    <div class="page-heading">
      <span class="eyebrow">Plainly, and in public</span>
      <h1>What Idlehand stores.</h1>
      <p class="lead">The web service keeps a small account record so you can sign in, pick repositories, and see what your local runner did. This is what is stored today, why it is kept, and how long it lasts.</p>
    </div>
    <section class="section panel" aria-labelledby="stored-title">
      <h2 id="stored-title">What is stored, and why</h2>
      <p>After you sign in, Idlehand stores your GitHub user id, login, name, and avatar URL so the app can show who you are.</p>
      <p>The web app stores the OAuth access token GitHub issues at sign-in so it can list repositories on your account, encrypted so a copy of the database alone does not reveal it. The default scope is <code>read:user</code>.</p>
      <p>Idlehand stores CLI tokens so your local runner can read your repository selections and post run-report summaries. Signing in through the GitHub CLI checks your GitHub token and does not store that token. A browser approval stores a CLI token the same way.</p>
      <p>Your repository selections are stored so the next run knows what to work on, and so the public shortlist can show how many people included a project.</p>
      <p>Each finished task can post run-report summaries (repository, kind, provider, outcome, optional URL, cost, and duration) so the Repos page can show recent work.</p>
      <p>Your board stores tickets your local runner creates and updates: the repository, the source link, a title and description, a priority, the notes timeline written by the agents and by you, and the GitHub actions held for your approval (comments, reviews, merges, issues, and the text they would post). Tickets also keep the data the runner needs to resume them, such as a local checkout path.</p>
      <p>Each agent run posts a cost record (agent role, subscription, repository, ticket, cost, whether the cost is an estimate, and duration) so the board and Settings can show spending against your limits.</p>
      <p>Your settings are stored too: standing instructions for each agent, spending limits per subscription, and how many agents may run at once.</p>
      <h2>How long it lasts</h2>
      <p>The browser session cookie lasts 30 days, and the service rejects it after that even if it was copied. CLI tokens expire 30 days after they are issued.</p>
      <p>Signing out ends that session on the server, so a copied cookie stops working, deletes the stored GitHub OAuth access token, and asks GitHub to revoke it. It does not revoke your CLI tokens. Account records, repository selections, run-report summaries, tickets, agent-run cost records, and settings remain stored after you sign out.</p>
      <p class="fine-print">Device-login codes expire after 15 minutes and are deleted once used.</p>
    </section>
  </Layout>
);
