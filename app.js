document.addEventListener('DOMContentLoaded', () => {
  const attendanceForm = document.getElementById('attendance-form');
  const resultBox = document.getElementById('attendance-result');
  const studentForm = document.getElementById('student-form');
  const bulkUploadForm = document.getElementById('bulk-upload-form');
  const uploadResult = document.getElementById('upload-result');
  const alertBox = document.getElementById('student-result');
  const notificationsList = document.getElementById('notifications-list');

  const setMessage = (element, message, type) => {
    if (!element) return;
    element.className = `alert ${type}`;
    element.textContent = message;
  };

  if (attendanceForm) {
    attendanceForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(attendanceForm);
      const payload = Object.fromEntries(formData.entries());
      const submitButton = attendanceForm.querySelector('button[type="submit"]');
      submitButton.disabled = true;
      submitButton.textContent = 'Saving...';

      try {
        const response = await fetch('/api/attendance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Something went wrong');

        setMessage(resultBox, data.message || 'Attendance saved successfully.', 'success');
        attendanceForm.reset();
        setTimeout(() => window.location.reload(), 800);
      } catch (error) {
        setMessage(resultBox, error.message || 'Unable to save attendance.', 'error');
      } finally {
        submitButton.disabled = false;
        submitButton.textContent = 'Save Attendance';
      }
    });
  }

  if (studentForm) {
    studentForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(studentForm);
      const payload = Object.fromEntries(formData.entries());
      const submitButton = studentForm.querySelector('button[type="submit"]');
      submitButton.disabled = true;
      submitButton.textContent = 'Registering...';

      try {
        const response = await fetch('/api/students', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Unable to register student');
        setMessage(alertBox, data.message || 'Student registered successfully.', 'success');
        studentForm.reset();
        setTimeout(() => window.location.reload(), 900);
      } catch (error) {
        setMessage(alertBox, error.message || 'Unable to register student.', 'error');
      } finally {
        submitButton.disabled = false;
        submitButton.textContent = 'Register Student';
      }
    });
  }

  if (bulkUploadForm) {
    bulkUploadForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(bulkUploadForm);
      const submitButton = bulkUploadForm.querySelector('button[type="submit"]');
      submitButton.disabled = true;
      submitButton.textContent = 'Uploading...';

      try {
        const response = await fetch('/api/students/upload', {
          method: 'POST',
          body: formData
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Bulk upload failed');
        setMessage(uploadResult, data.message || 'Upload completed.', 'success');
        bulkUploadForm.reset();
        setTimeout(() => window.location.reload(), 1000);
      } catch (error) {
        setMessage(uploadResult, error.message || 'Unable to upload CSV.', 'error');
      } finally {
        submitButton.disabled = false;
        submitButton.textContent = 'Import CSV';
      }
    });
  }

  const refreshNotifications = async () => {
    if (!notificationsList) return;

    try {
      const response = await fetch('/api/notifications');
      const notifications = await response.json();
      notificationsList.innerHTML = notifications.map((item) => `
        <li class="notification-item ${item.type || 'info'}">
          <strong>${item.title}</strong>
          <span>${item.message}</span>
          <small>${new Date(item.created_at).toLocaleString()}</small>
        </li>
      `).join('');
    } catch (error) {
      notificationsList.innerHTML = '<li class="notification-item warning"><strong>Notification service unavailable</strong></li>';
    }
  };

  if (notificationsList) {
    refreshNotifications();
    setInterval(refreshNotifications, 15000);
  }

  const chartCanvas = document.getElementById('attendance-chart');
  if (chartCanvas && window.Chart) {
    const departmentSummary = JSON.parse(chartCanvas.dataset.summary || '[]');
    const labels = departmentSummary.map((item) => item.name || 'Department');
    const values = departmentSummary.map((item) => Number(item.present_rate || 0));

    new Chart(chartCanvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label: 'Attendance %',
          data: values,
          backgroundColor: ['#3e7bff', '#34c38f', '#f8b84e', '#ff7c7c', '#8b5cf6', '#14b8a6'],
          borderRadius: 10
        }]
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          y: {
            beginAtZero: true,
            max: 100,
            ticks: { callback: (value) => value + '%' }
          }
        }
      }
    });
  }
});
