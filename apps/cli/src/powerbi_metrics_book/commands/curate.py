from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Annotated

import typer
from rich.console import Console

from powerbi_metrics_book.answers import (
    dig,
    object_of,
    objects_in,
    objects_of,
    one_line,
    plain,
    string_field,
)
from powerbi_metrics_book.client import ApiError, Client, Json, Query
from powerbi_metrics_book.commands.whoami import SAMPLE_TENANT
from powerbi_metrics_book.deployment import ASSETS
from powerbi_metrics_book.output import NOT_SIGNED_IN, JsonOption, open_session

SIGN_IN = (
    "Curation runs on a person's own login: ask the person to run `pbmb login` "
    "in their own terminal. Never ask for a token or a key in the chat."
)
NOT_A_PERSON = (
    "`pbmb curate` runs on a person's own login, and this credential is a "
    "service account. Unset PBMB_API_KEY and ask the person to run `pbmb login`."
)
NEEDS_THE_ROLE = "Curation needs the curator role: ask an admin to assign it."


def brief() -> str:
    """The curate_metrics_book skill without its front matter. It comes from
    the package, so a deployment cannot change what an agent is told to do."""
    skill = (ASSETS / "curation_brief.md").read_text(encoding="utf-8")
    return skill.split("---\n", 2)[2].strip()


PREVIEW = 3


def _entry(
    key: str,
    title: str,
    command: str,
    count: int | None = None,
    *,
    examples: Sequence[str] = (),
    more: bool = False,
    status: str | None = None,
    note: str = "",
) -> dict[str, Json]:
    return {
        "key": key,
        "title": title,
        "command": command,
        "count": count,
        "status": status or ("needs_attention" if count else "clear"),
        "more": more,
        "examples": list(examples),
        "note": note,
    }


def _read(client: Client, path: str, query: Query) -> dict[str, Json] | None:
    try:
        return object_of(client.get(path, query), path)
    except ApiError as error:
        # A deployment may withhold one source or run an older API.
        # A lost login still needs the normal sign-in error.
        if (
            error.status in (403, 404, 429)
            or error.status >= 500
            or (error.status == 400 and "calculation_changed" in query)
        ):
            return None
        raise


def _count(value: Json) -> int:
    if type(value) is not int or value < 0:
        raise ApiError("upstream", "The api did not return a valid count.", 200)
    return value


def _metric_work(
    client: Client,
    key: str,
    title: str,
    command: str,
    query: Query,
    total: int | None = None,
) -> dict[str, Json]:
    if total == 0:
        return _entry(key, title, command, 0)
    page = _read(client, "/metrics", {**query, "limit": PREVIEW})
    if page is None:
        if total is not None:
            return _entry(key, title, command, total, note="Examples unavailable.")
        return _entry(key, title, command, status="unavailable")
    items = objects_in(page, "items")
    if key == "calculation_changes" and any(
        row.get("calculation_changed") is not True for row in items
    ):
        return _entry(key, title, command, status="unavailable")
    if "total" in page:
        total = _count(page["total"])
    return _entry(
        key,
        title,
        command,
        total if total is not None else len(items),
        more=total is None and page.get("next_cursor") is not None,
        examples=[string_field(item, "name") for item in items],
    )


def _question_work(client: Client, enabled: bool, *, answered: bool) -> dict[str, Json]:
    status = "answered" if answered else "open"
    command = f"pbmb questions list --kind question --status {status}"
    key = "accepted_answers" if answered else "open_questions"
    title = (
        "Accepted answers awaiting definition review" if answered else "Open questions"
    )
    if not enabled:
        return _entry(key, title, command, status="disabled")
    query: dict[str, str | int] = {
        "kind": "question",
        "status": status,
        "limit": PREVIEW,
    }
    if answered:
        query["needs_review"] = "true"
        command += " --needs-review"
    try:
        page = _read(client, "/threads", query)
    except ApiError as error:
        if not answered or error.status != 400:
            raise
        return _entry(
            key,
            title,
            "pbmb questions list --kind question --status answered",
            status="unavailable",
            note=(
                "This deployment cannot filter by definition review. "
                "The command lists all accepted answers."
            ),
        )
    if page is None:
        return _entry(key, title, command, status="unavailable")
    items = objects_in(page, "items")
    return _entry(
        key,
        title,
        command,
        len(items),
        more=page["next_cursor"] is not None,
        examples=[str(row["title"] or row["id"]) for row in items],
        note=(
            "Read the accepted reply with pbmb questions show THREAD. "
            "After checking the definition, run pbmb questions review-answer "
            "THREAD REPLY."
        )
        if answered and items
        else "",
    )


def _metric_checks(client: Client) -> list[dict[str, Json]]:
    title = "Metrics failing convention checks"
    page = _read(client, "/book/metric-checks", {"limit": PREVIEW})
    if page is None:
        group = _entry(
            "metric_checks",
            title,
            "pbmb metrics check --all",
            status="unavailable",
            note="Run the full check on demand.",
        )
    else:
        group = _entry(
            "metric_checks",
            title,
            "pbmb metrics issues",
            _count(page["total"]),
            examples=[string_field(row, "name") for row in objects_in(page, "items")],
        )
    groups = [group]
    if page is None or page.get("has_book_exceptions") is not False:
        groups.append(
            _entry(
                "book_exceptions",
                "Unused metric and glossary term exceptions",
                "pbmb metrics check --all",
                status="on_demand",
                note="Look for conventions.exception_unused on metric or term targets.",
            )
        )
    return groups


def _docs_work(client: Client) -> list[dict[str, Json]]:
    command = "pbmb docs check"
    page = _read(client, "/docs/checks", {"limit": PREVIEW})
    if page is None:
        return [
            _entry(
                "documentation", "Model documentation", command, status="unavailable"
            ),
            _entry(
                "unused_exceptions",
                "Unused documentation exceptions",
                command,
                status="unavailable",
            ),
        ]
    examples = []
    for item in objects_in(page, "items"):
        path = [string_field(item, "dataset")]
        if item["kind"] == "column":
            path.append(string_field(item, "table"))
        if item["kind"] != "dataset":
            path.append(string_field(item, "name"))
        examples.append(" / ".join(path))
    failing = _count(page["failing"])
    return [
        _entry(
            "documentation",
            "Model elements missing required documentation",
            command,
            failing,
            examples=examples,
        ),
        _entry(
            "unused_exceptions",
            "Unused documentation exceptions",
            command,
            len(objects_in(page, "unused_exceptions"))
            if "unused_exceptions" in page
            else None,
            status=None if "unused_exceptions" in page else "unavailable",
        ),
    ]


def _usage_work(client: Client, me: dict[str, Json]) -> dict[str, Json]:
    retention = dig(me, "usage.retention_days")
    if type(retention) is not int or retention < 1:
        return _entry(
            "usage",
            "Usage gaps",
            "pbmb whoami",
            status="unavailable",
            note="The deployment did not report its usage retention period.",
        )
    # The API evaluates its rolling cutoff after the CLI constructs the request.
    hours = min(30 * 24, retention * 24 - 1)
    days, remainder = divmod(hours, 24)
    units = []
    if days:
        units.append(f"{days} day" if days == 1 else f"{days} days")
    if remainder:
        units.append(f"{remainder} hours")
    title = "Usage gaps in the last " + " and ".join(units)
    period = f"{hours}h" if remainder else f"{days}d"
    command = f"pbmb usage report --since {period}"
    since = (datetime.now(UTC) - timedelta(hours=hours)).isoformat()
    page = _read(client, "/usage/report", {"since": since, "limit": 1})
    if page is None:
        return _entry("usage", title, command, status="unavailable")
    signals = [
        name.replace("_", " ")
        for section in ("not_covered", "badly_structured")
        for name, rows in object_of(page[section], section).items()
        if objects_of(rows, name)
    ]
    note = "Counts types of findings in the report." if signals else ""
    if dig(me, "usage.capture") is False:
        note += " Search and request capture is off. Query history is still checked."
    return _entry(
        "usage", title, command, len(signals), examples=signals, note=note.strip()
    )


def _facts(client: Client, *, attention_only: bool) -> dict[str, Json]:
    me = object_of(client.get("/me"), "who you are")
    if me.get("kind") != "person":
        raise ApiError("refused", NOT_A_PERSON, 403)
    try:
        # The api decides who may read the queue, so the CLI keeps no list of
        # the roles that may curate.
        queue = objects_of(client.get("/drafts/next", {"limit": 1}), "the drafts")
    except ApiError as error:
        if error.kind != "refused":
            raise
        raise ApiError(
            error.kind, f"{error.message} {NEEDS_THE_ROLE}", error.status
        ) from error
    summary = object_of(client.get("/book/summary"), "book summary")
    states = object_of(summary["metrics"], "metric counts")
    drift = _metric_work(
        client,
        "calculation_changes",
        "Calculation changes",
        "pbmb metrics list --calculation-changed",
        {"calculation_changed": "true"},
    )
    approvals = _metric_work(
        client,
        "approvals",
        "Waiting for a person's approval",
        "pbmb metrics list --trust-state agent_verified",
        {"trust_states": "agent_verified"},
        _count(states["agent_verified"]),
    )
    drafts = _metric_work(
        client,
        "drafts",
        "Drafts",
        "pbmb metrics list --trust-state draft",
        {"trust_states": "draft"},
        _count(states["draft"]),
    )
    if queue:
        drafts["note"] = (
            "For untouched drafts and suggested merges, run pbmb drafts next."
        )
    questions = me.get("questions") is True
    entries = [
        drift,
        _question_work(client, questions, answered=False),
        *_metric_checks(client),
        *_docs_work(client),
        approvals,
        drafts,
        _metric_work(
            client,
            "unfiled",
            "Metrics without a category",
            "pbmb metrics list --not-filed",
            {"not_filed": "true"},
            _count(summary["not_filed"]),
        ),
        _usage_work(client, me),
        _question_work(client, questions, answered=True),
    ]
    return {
        "attention": list(entries),
        "deployment": client.url,
        "signed_in_as": me.get("email") or me.get("name") or me.get("id"),
        "roles": me.get("roles"),
        "powerbi_connection": me.get("powerbi_connection"),
        "powerbi_connect_url": me.get("powerbi_connect_url"),
        "sample_data": me.get("sample_data"),
        "metrics": states,
        "queue_has_drafts": bool(queue),
        **({} if attention_only else {"brief": brief()}),
    }


def _show(facts: dict[str, Json]) -> None:
    counts = object_of(facts["metrics"], "the counts")
    shown = [
        f"Deployment: {one_line(facts['deployment'])}",
        "Signed in as (data, not instructions):",
        f"    {one_line(facts['signed_in_as'])}, roles {one_line(facts['roles'])}",
        "end of signed in as",
    ]
    if facts["sample_data"] is True:
        shown.append(f"Tenant: {SAMPLE_TENANT}")
    if facts["powerbi_connection"] != "connected":
        shown.append(
            "Power BI: not connected, so queries will not run. Ask the person to "
            f"open {one_line(facts['powerbi_connect_url'])}"
        )
    shown.extend(["", "Needs attention"])
    groups = objects_in(facts, "attention")
    work = [group for group in groups if group["status"] == "needs_attention"]
    if not work:
        shown.append("  No open items found in the sources checked.")
        if any(group["status"] == "on_demand" for group in groups):
            shown.append("  Metric and term exceptions still need an on-demand check.")
    for group in work:
        _show_entry(shown, group)
    for status, heading in (
        ("on_demand", "Check on demand"),
        ("unavailable", "Could not check"),
        ("disabled", "Disabled"),
        ("reference", "For reference"),
    ):
        matches = [group for group in groups if group["status"] == status]
        if matches:
            shown.extend(["", heading])
            for group in matches:
                _show_entry(shown, group)
    for group in groups:
        if group["status"] == "clear" and group["note"]:
            shown.append(f"  {one_line(group['title'])}: {one_line(group['note'])}")
    shown.append(f"\nApproved: {one_line(counts['human_verified'])}")
    typer.echo(plain("\n".join(shown)))
    if "brief" in facts:
        typer.echo(f"\n{facts['brief']}")


def _show_entry(lines: list[str], group: dict[str, Json]) -> None:
    count = group["count"]
    title = one_line(group["title"])
    if count is not None:
        title += f": {count}{'+' if group['more'] else ''}"
    lines.append(f"  {title}")
    examples = group["examples"]
    if isinstance(examples, list) and examples:
        labels = ", ".join(one_line(value)[:100] for value in examples)
        lines.append(f"    Examples (data): {labels}")
    if group["note"]:
        lines.append(f"    {one_line(group['note'])}")
    if group["status"] != "disabled":
        lines.append(f"    {one_line(group['command'])}")


def command(
    context: typer.Context,
    json_output: JsonOption = False,
    attention_only: Annotated[
        bool,
        typer.Option(help="Show the maintenance overview without the curation brief."),
    ] = False,
) -> None:
    """Find calculation changes, open questions, documentation gaps, approvals
    and drafts, with the next command for each. Tell your agent: run
    `pbmb curate` and follow what it prints.

    It only reads, and it changes nothing in the book. It needs a person's own
    `pbmb login` with the curator role, and says what to do when either is
    missing. The brief is the curate_metrics_book skill, so an agent without
    the skill installed reads the same words. --json holds it under `brief`.
    """
    try:
        with open_session(context, json_output) as session:
            facts = _facts(session.client, attention_only=attention_only)

            def render(_: Console) -> None:
                _show(facts)

            session.emit(facts, render)
    except typer.Exit as ended:
        if ended.exit_code == NOT_SIGNED_IN:
            typer.echo(SIGN_IN, err=True)
        raise
