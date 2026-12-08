import { NextResponse } from "next/server";
import {
  startAwsQuickLogin, awsQuickLoginStatus, finishAwsQuickLogin, cancelAwsQuickLogin,
  importLocalAwsQuickSessions,
} from "@/lib/oauth/services/aws-quick";

export const runtime = "nodejs";

export async function GET(request, { params }) {
  const { action } = await params;
  try {
    if (action === "authorize") return NextResponse.json(await startAwsQuickLogin());
    if (action === "status") {
      const id = new URL(request.url).searchParams.get("attemptId");
      return NextResponse.json(awsQuickLoginStatus(id));
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 404 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request, { params }) {
  const { action } = await params;
  try {
    const body = await request.json();
    if (action === "exchange") {
      return NextResponse.json(await finishAwsQuickLogin(body.attemptId, body.callbackUrl));
    }
    if (action === "cancel") {
      cancelAwsQuickLogin(body.attemptId);
      return NextResponse.json({ success: true });
    }
    if (action === "import-existing") {
      return NextResponse.json(await importLocalAwsQuickSessions());
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 404 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
