import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { useParams } from "react-router-dom";
import { Button } from "@paperclipai/ui-kit/button";
import { ApiError } from "../api/client";
import { teamApi } from "../api/team";
import { workspaceApi } from "../api/workspace";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { EmptyState } from "../components/EmptyState";
import { OrqestraFrame, OrqestraHeading } from "../components/OrqestraFrame";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState } from "../components/QueryView";

/**
 * `/join/:token`: an invite link to a team. Signing in comes first (the route
 * is inside RequireWorkspace, which returns here). Joining keeps the person's
 * own workspace and opens the team.
 */
export function JoinTeam() {
  const { token = "" } = useParams<{ token: string }>();
  const { user, workspaces, switchTo } = useWorkspace();
  const queryClient = useQueryClient();
  const invite = useQuery({ queryKey: queryKeys.team.invite(token), queryFn: () => teamApi.invite(token), retry: false });
  const join = useMutation({
    mutationFn: async () => {
      const joined = await teamApi.accept(token);
      const list = await queryClient.fetchQuery({ queryKey: queryKeys.workspaces(user.id), queryFn: workspaceApi.list, staleTime: 0 });
      return list.workspaces.find((item) => item.companyId === joined.companyId) ?? null;
    },
    onSuccess: (team) => { if (team) switchTo(team.issuePrefix); },
  });
  const already = invite.data ? workspaces.find((item) => item.companyId === invite.data.companyId) : undefined;

  let body;
  if (invite.isLoading) body = <PageSkeleton variant="detail" />;
  else if (invite.isError) {
    body = invite.error instanceof ApiError && invite.error.status === 404
      ? <EmptyState icon={Users} message="This invite link has expired or was already used. Ask the person who sent it for a new one." />
      : <QueryErrorState size="page" error={invite.error} action="open the invite" onRetry={() => void invite.refetch()} />;
  } else if (invite.data) {
    const teamName = invite.data.companyName ?? "this team";
    body = (
      <div className="orq-reading space-y-6">
        <OrqestraHeading
          title={`Join ${teamName}`}
          lede={invite.data.invitedByUserName ? `${invite.data.invitedByUserName} invited you.` : "You were invited to this team."}
        />
        <p className="text-base text-orq-ink">
          You'll see the team's requests and can send your own. Your own workspace stays as it is, and you can switch between them from the top bar.
        </p>
        {already ? (
          <Button className="min-h-11" onClick={() => switchTo(already.issuePrefix)}>Open {teamName}</Button>
        ) : (
          <Button className="min-h-11" onClick={() => join.mutate()} disabled={join.isPending}>{join.isPending ? "Joining…" : `Join ${teamName}`}</Button>
        )}
        {join.isError ? <p role="alert" className="text-sm text-orq-danger">You didn't join. The link may have been used already. Try again or ask for a new link.</p> : null}
      </div>
    );
  }
  return <OrqestraFrame title="Join a team">{body}</OrqestraFrame>;
}
