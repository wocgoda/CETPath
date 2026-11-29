import { Navigate, Outlet, useLocation } from "react-router";
import { useMe } from "@/lib/auth";
import { IS_PREVIEW } from "@/lib/preview";
import { LoadingBlock } from "./ui";

/** 严格登录守卫：预览版除外，未登录（且无有效本人离线许可）一律跳到 /welcome */
export function AuthGate({ adminOnly = false }: { adminOnly?: boolean }) {
  const me = useMe();
  const { pathname } = useLocation();
  if (IS_PREVIEW) return <Outlet />;
  if (me === undefined) return <LoadingBlock text="正在校验账号会话…" />;
  if (!me) return <Navigate to="/welcome" state={{ from: pathname }} replace />;
  if (adminOnly && me.role !== "admin") return <Navigate to="/" replace />;
  return <Outlet />;
}
