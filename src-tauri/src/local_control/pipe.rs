//! 本地控制的 Windows 传输层。每个连接只接收一行 UTF-8 JSON、返回一行 JSON。
use std::{future::Future, io, time::Duration};

use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use windows::{
    core::{Owned, HSTRING},
    Win32::{
        Foundation::{ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_NOT_CONNECTED, HLOCAL},
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        },
    },
};
use winsafe::{co, ConvertSidToStringSid, TokenInfo, HPROCESS};

// Multi-task drafts can include large editor exports. Bound the frame before parsing.
const MAX_REQUEST: usize = 512 * 1024;
const MAX_CLIENTS: usize = 8;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

fn current_user_acl() -> io::Result<HSTRING> {
    // 必须取进程令牌的 User，提升权限后的 Owner 可能是整个管理员组。
    let token = HPROCESS::GetCurrentProcess()
        .OpenProcessToken(co::TOKEN::QUERY)
        .map_err(io::Error::other)?;
    let TokenInfo::User(user) = token
        .GetTokenInformation(co::TOKEN_INFORMATION_CLASS::User)
        .map_err(io::Error::other)?
    else {
        return Err(io::ErrorKind::PermissionDenied.into());
    };
    let sid = user.User.Sid().ok_or(io::ErrorKind::PermissionDenied)?;
    let sid = ConvertSidToStringSid(sid).map_err(io::Error::other)?;
    Ok(HSTRING::from(format!("D:P(A;;GRGW;;;{sid})")))
}

fn create(name: &str, acl: &HSTRING, first: bool) -> io::Result<NamedPipeServer> {
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // SAFETY: 转换成功时返回的自相对描述符由 LocalFree 释放。Owned 和 attributes
    // 都活到同步 CreateNamedPipeW 返回，创建失败时也释放。禁止回退到默认 DACL。
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            acl,
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(io::Error::other)?;
        let owner = Owned::new(HLOCAL(descriptor.0));
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: owner.0,
            bInheritHandle: false.into(),
        };
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(name, std::ptr::from_mut(&mut attributes).cast())
    }
}

async fn read_frame(stream: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    // 留出 CRLF 的空间。即使对端不发送换行，也不会无限增长或在 EOF 时执行半条指令。
    let mut input = BufReader::new(stream).take((MAX_REQUEST + 2) as u64);
    let mut line = Vec::new();
    input.read_until(b'\n', &mut line).await?;
    if line.pop() != Some(b'\n') {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    if line.len() > MAX_REQUEST
        || line.iter().all(u8::is_ascii_whitespace)
        || std::str::from_utf8(&line).is_err()
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(line)
}

/// 先在调用方创建第一个实例。只有 ACL 设置与管道绑定都成功才允许界面发放配对信息。
pub(super) fn listen<F, Fut>(name: String, handle: F) -> io::Result<JoinHandle<()>>
where
    F: Fn(Vec<u8>) -> Fut + Send + Sync + Clone + 'static,
    Fut: Future<Output = Vec<u8>> + Send + 'static,
{
    let acl = current_user_acl()?;
    let listener = create(&name, &acl, true)?;
    Ok(tokio::spawn(async move {
        if let Err(e) = serve(&name, &acl, listener, handle).await {
            log::error!("Local control unavailable: {e}");
        }
    }))
}

/// 同时保持一个监听实例。撤销时终止监听任务，JoinSet 随之关闭所有已接入的会话。
async fn serve<F, Fut>(
    name: &str,
    acl: &HSTRING,
    mut listener: NamedPipeServer,
    handle: F,
) -> io::Result<()>
where
    F: Fn(Vec<u8>) -> Fut + Send + Sync + Clone + 'static,
    Fut: Future<Output = Vec<u8>> + Send + 'static,
{
    let mut clients = JoinSet::new();
    loop {
        if clients.len() == MAX_CLIENTS {
            clients.join_next().await;
        }
        let result = listener.connect().await;
        let mut client = listener;
        // 先创建下一实例再释放旧句柄，避免出现可被其它进程抢占的窗口。
        listener = create(name, acl, false)?;
        if let Err(err) = result {
            // 对端可能在 CreateNamedPipe 和 ConnectNamedPipe 之间已经连上又退出。
            if let Some(code) = err.raw_os_error() {
                if [ERROR_NO_DATA, ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED]
                    .iter()
                    .any(|e| e.0 == code as u32)
                {
                    continue;
                }
            }
            return Err(err);
        }

        let handle = handle.clone();
        clients.spawn(async move {
            let Ok(Ok(request)) = timeout(IO_TIMEOUT, read_frame(&mut client)).await else {
                return;
            };
            let response = handle(request).await;
            let write = async {
                client.write_all(&response).await?;
                client.write_all(b"\n").await
            };
            if timeout(IO_TIMEOUT, write).await.is_err() {
                let _ = client.disconnect();
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::windows::named_pipe::ClientOptions;

    #[tokio::test]
    async fn bounds_frames_and_requires_a_complete_utf8_line() {
        let payload = "x".repeat(MAX_REQUEST);
        for end in ["\n", "\r\n"] {
            let line = format!("{payload}{end}");
            assert_eq!(
                read_frame(line.as_bytes()).await.unwrap(),
                payload.as_bytes()
            );
            let over = format!("{payload}x{end}");
            assert!(read_frame(over.as_bytes()).await.is_err());
        }
        for invalid in [b"".as_slice(), b"{}", b"\n", b" \r\n", b"\xff\n"] {
            assert!(read_frame(invalid).await.is_err());
        }
    }

    #[tokio::test]
    async fn real_pipe_limits_requests_and_survives_early_disconnect() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let name = format!(r"\\.\pipe\mxu-local-control-test-{}", std::process::id());
        let calls = Arc::new(AtomicUsize::new(0));
        let server = {
            let name = name.clone();
            let calls = calls.clone();
            listen(name, move |bytes| {
                calls.fetch_add(1, Ordering::Relaxed);
                std::future::ready(bytes)
            })
            .unwrap()
        };
        let connect = || async {
            timeout(Duration::from_secs(3), async {
                loop {
                    if let Ok(client) = ClientOptions::new().open(&name) {
                        break client;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("pipe unavailable")
        };
        let mut slow = connect().await;
        assert_eq!(
            create(&name, &current_user_acl().unwrap(), true)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied,
        );
        slow.write_all(b"{").await.unwrap();
        drop(connect().await);
        let mut partial = connect().await;
        partial.write_all(b"{}").await.unwrap();
        drop(partial);

        let mut client = connect().await;
        client
            .write_all("{\"id\":\"日服\"}\r\n{}\n".as_bytes())
            .await
            .unwrap();
        let reply = timeout(Duration::from_secs(3), read_frame(client))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply, "{\"id\":\"日服\"}".as_bytes());
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        server.abort();
    }
}
