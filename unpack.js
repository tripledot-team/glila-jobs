// Unpacks public.zip (website files) and videos.zip (video clips) into ./public during the Render build.
// This lets the whole project be uploaded to GitHub as single files.
const fs = require('fs'), path = require('path'), AdmZip = require('adm-zip');
for (const name of ['public.zip', 'videos.zip']) {
  const zip = path.join(__dirname, name);
  if (fs.existsSync(zip)) { new AdmZip(zip).extractAllTo(__dirname, true); console.log('Unpacked', name); }
  else console.log('No', name, 'found');
}
