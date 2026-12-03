import { NextResponse } from 'next/server';
import { deleteSession } from '@/lib/admin/session';
import { success, error, INTERNAL_ERROR } from '@/lib/api-response';

export async function POST() {
  try {
    await deleteSession();
    return NextResponse.json(success({ message: 'Logged out' }));
  } catch (err) {
    console.error('Logout failed:', err);
    return NextResponse.json(error(INTERNAL_ERROR, '登出失败，请稍后重试'), { status: 500 });
  }
}
