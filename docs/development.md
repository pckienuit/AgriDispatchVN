# Phát triển

## Yêu cầu

- Node.js 26 LTS và npm
- PostgreSQL 17 (cài local hoặc chạy qua Docker Compose)
- Docker và Docker Compose (tùy chọn)

## Cài đặt

```bash
npm ci
cp .env.example .env
```

`npm ci` dùng `package-lock.json` đã commit.

## Biến môi trường

| Biến | Ghi chú |
| --- | --- |
| `DATABASE_URL` | Chuỗi kết nối PostgreSQL. Production lấy từ môi trường, không commit. |
| `PORT` | Cổng app đọc khi chạy. Giá trị dev nằm trong `.env.example`. |
| `TEST_DATABASE_URL` | Chỉ dùng cho `npm run test:integration`. Tên DB phải kết thúc `_test`. Test xóa toàn bộ schema `public`; tuyệt đối không trỏ DB dùng chung. |
| `APP_PORT` | Compose: cổng trên máy host map tới app. Mặc định 3000, bind `127.0.0.1`. |
| `PG_PORT` | Compose: cổng trên máy host map tới PostgreSQL. Mặc định 5433, bind `127.0.0.1`. |

Thông tin đăng nhập mẫu chỉ dành local, không dùng cho production. Compose đọc `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`; URL nội bộ app dùng hostname `db`, còn lệnh npm trên host dùng `DATABASE_URL`. Nếu đổi mật khẩu, phải URL-encode khi đưa vào URL; Compose local hiện dùng mẫu chữ/số/underscore. Profile test dùng thông tin riêng, không đọc password DB ứng dụng.

## Lệnh

| Lệnh | Việc làm |
| --- | --- |
| `npm run dev` | Chạy server, tự khởi động lại khi đổi file |
| `npm start` | Chạy server không watch |
| `npm test` | Unit test và test HTTP/config bằng `node:test` |
| `npm run test:integration` | Test DB và migration thật, cần `TEST_DATABASE_URL` |
| `npm run test:production-matrix -- --mode dev44` | Gate DEV-44: PG17 có deadline, evidence safety integration suites bắt buộc, snapshot nguồn đóng băng, matrix role/viewport/theme và report inventory fail-closed. Kết quả upload chỉ chứng minh local disk, không phải Azure. |
| `npm run test:production-matrix -- --mode all` | Các suite browser-v2 trong inventory hiện hành cùng gate evidence safety. `all` là inventory browser-v2, không phải mọi test toàn repo. |
| `npm run lint` | Chạy `eslint .` |
| `npm run db:migrate` | Áp dụng migration |

Kiểm tra nhanh sau khi chạy dev:

```bash
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/ready
```

`/ready` trả 503 khi không kết nối được DB.

## Docker Compose (local)

```bash
docker compose --env-file .env -f infra/compose.yaml up --build -d --wait
docker compose --env-file .env -f infra/compose.yaml exec app npm run db:migrate
docker compose --env-file .env -f infra/compose.yaml down
```

- Service `app` chạy ở chế độ production. Service `db` dùng PostgreSQL 17 với hostname nội bộ `db`.
- Compose không tự chạy migration. Chạy `npm run db:migrate` như bước riêng.
- `/` chuyển đến `/landing/`. Mở `/v2/` để dùng giao diện chia theo vai trò hoặc `/legacy/` để dùng giao diện cũ.
- Ảnh bằng chứng lưu riêng trong volume `evidence_data`, không nằm trong thư mục công khai. `down` giữ cả ảnh và DB; sao lưu cả hai khi cần giữ hồ sơ. Ảnh gốc giữ nguyên metadata, ảnh thu nhỏ không giữ EXIF. Không dùng đồng thời kho local và cấu hình Azure Blob.
- Chạy toàn bộ lint/test trong container bằng DB riêng dùng một lần:

```bash
docker compose --env-file .env -f infra/compose.yaml --profile test run --build --rm test
docker compose --env-file .env -f infra/compose.yaml --profile test down
```

Profile test bind PostgreSQL ở `127.0.0.1:5434`, dùng tmpfs cho dữ liệu. Không chạy đồng thời hai bộ integration test trên cùng DB. `down` giữ volume DB ứng dụng; `down -v` xóa dữ liệu nên chỉ dùng khi cố ý reset local.

Nếu chạy integration từ host: khởi động `docker compose --env-file .env -f infra/compose.yaml --profile test up -d --wait test-db` trước, rồi `npm run test:integration`. `.env.example` khớp thông tin của DB test này.

## Chạy hai service trên host

Sau khi chạy migration, khởi động account-service ở terminal riêng. Dùng `INTERNAL_SERVICE_TOKEN` ngẫu nhiên ít nhất 32 ký tự, truyền qua môi trường cho cả hai process; không lưu vào Git hoặc đưa lên issue.

- Account: đặt `PORT=3001`, `DATABASE_URL`, `INTERNAL_SERVICE_TOKEN`, rồi chạy `node server/src/account-server.js`.
- Booking: đặt `PORT=3000`, `DATABASE_URL`, `INTERNAL_SERVICE_TOKEN`, `ACCOUNT_SERVICE_URL=http://127.0.0.1:3001`, rồi chạy `npm start`.
- Seed local: `SEED_CATALOG_CONFIRM=local-synthetic node server/scripts/seed-catalog.js` với `DATABASE_URL` trỏ loopback và môi trường không phải production. Script từ chối cloud/production; seed trong cloud cần bước riêng được duyệt.
- Không truyền cấu hình account thì process booking chỉ chạy scaffold health/static, không mở route nghiệp vụ. Cấu hình thiếu một trong URL/secret sẽ bị từ chối.
- `/api/auth/*` và `/api/me` được gateway allowlist trên booking-service chuyển tới account-service. Browser dùng URL tương đối cùng origin; không bật CORS rộng. Gateway không chuyển cookie hoặc credential nội bộ do client gửi.

Integration account/catalog dùng DB riêng được tạo từ `TEST_DATABASE_URL`, vì vậy local/CI test login cần quyền `CREATEDB`. DB root phải là `_test` ở loopback hoặc hostname Compose `test-db`; không trỏ DB dùng chung. Cả Docker host-network và Compose test profile đã chạy được. Compose app/account/DB cũng đã kiểm restart giữ session và thửa ruộng; migration là bước riêng.

Throttle demo: 5 lần đăng nhập sai/email, 30 lượt login/IP và 10 đăng ký/IP trong 900 giây. IP lấy từ socket, chưa tin proxy header; sau reverse proxy các client dùng chung bucket. Đây là giới hạn đã biết, không phải cấu hình cloud production đã nghiệm thu.

## Làm việc theo task

- Tạo branch `feat/<ma-task>-<mo-ta>` hoặc `fix/<ma-task>-<mo-ta>` từ `main`; một PR tập trung một task.
- Người nhận task thêm module và test khi bắt đầu; không dựng trước hàng loạt module rỗng.
- Chỉ dùng dữ liệu giả lập có nhãn. Không đưa workspace demo/nghiên cứu vào dependency của repo.
- Chưa có branch protection hay lời mời collaborator; quyền truy cập team cần chủ repo cấp riêng.

## Quy tắc khi thay đổi

- Không commit `.env` hay secret.
- Migration mới là file mới. Không sửa file đã áp dụng.
- Trước khi mở PR, chạy các lệnh liên quan trong [pull_request_template](../.github/pull_request_template.md).
