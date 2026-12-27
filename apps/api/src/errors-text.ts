/** Sentences shown in the app. Upstream error bodies are never forwarded: they may echo request data. */
export function describe(code: string, provider: string): string {
  const messages: Record<string, string> = {
    provider_auth: `${provider} rejected the API key. Check it in Settings > Models.`,
    provider_model_not_found: `${provider} does not know this model. Check the model list in Settings > Models.`,
    provider_rate_limited: `${provider} is rate limiting requests. Try again in a moment.`,
    provider_rejected: `${provider} rejected the request (400 or 413).`,
    provider_error: `${provider} returned a server error.`,
    provider_unreachable: `Network error contacting ${provider}. Check the base URL in Settings > Models.`,
    provider_timeout: `${provider} did not answer in time.`,
    provider_bad_response: `${provider} sent a response that could not be read.`,
    stream_interrupted: `The connection to ${provider} was interrupted.`,
    run_not_active: "That run is no longer going, so it cannot be steered.",
    task_not_startable: "That task is already running or finished.",
    token_limit: "The run used its token budget and was stopped. Raise the limit in Settings > Limits.",
    time_limit: "The run took longer than its time limit and was stopped. Raise the limit in Settings > Limits.",
    daily_limit: "You have used today's token budget. Raise it in Settings > Limits or try again tomorrow.",
    approval_needed: "This action needs your approval, and this run cannot ask.",
    blocked_address: "That base URL points to a private address, which this server does not allow. Change it in Settings > Models.",
  };
  return messages[code] ?? "Something went wrong on the server.";
}
